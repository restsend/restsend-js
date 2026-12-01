import ServiceApi from './services'
import { Connection } from './connection'
import { logger, formatDate } from './utils'
import { ChatLog, Topic, User, Conversation, UploadResult, LogStatusSending } from './types'
import { ClientStore } from './store'

export class Client extends Connection {
    constructor(endpoint) {
        if (endpoint && endpoint.endsWith('/'))
            endpoint = endpoint.slice(0, -1)

        super(endpoint)
        this.services = new ServiceApi(endpoint)
        this.store = new ClientStore(this.services)

        this.handlers['typing'] = this._onTyping.bind(this)
        this.handlers['chat'] = this._onChat.bind(this)
        this.handlers['read'] = this._onRead.bind(this)
    }

    async _onTyping(topicId, senderId, req) {
        this.onTyping(topicId, senderId)
    }

    async _onChat(topicId, senderId, req) {
        let topic = await this.getTopic(topicId)
        if (!topic) {
            // bad topic id
            logger.warn('bad topic id', topicId)
            return
        }
        if (req.attendeeProfile) {
            this.store.updateUser(req.attendee, req.attendeeProfile)
        }


        let logItem = Object.assign(new ChatLog(), req)
        logItem.senderId = req.attendee

        Object.defineProperty(logItem, 'sender', {
            get: async () => {
                return await this.getUser(req.attendee) || req.attendeeProfile
            }
        })

        logItem.createdAt = formatDate(req.createdAt)
        logItem.updatedAt = formatDate(req.createdAt)

        const { code, hasRead } = this.onTopicMessage(topic, logItem) || {}
        if (hasRead) {
            this.doRead({ topicId, lastSeq: logItem.seq }).then()
        }
        let conversation = this.store.processIncoming(topic, logItem, hasRead)
        if (conversation) {
            this.onConversationUpdated(conversation)
        } else if (logItem.content?.type === 'conversation.removed') {
            this.onConversationRemoved(topicId)
        }
        return code
    }

    async _onRead(topicId, senderId, req) {
        // read marker synced from another device of mine
        let conversation = await this.getConversation(topicId)
        if (!conversation) {
            logger.warn('conversation not found for read marker', topicId, senderId, req)
            return
        }
        conversation.unread = 0
        if (req.seq) {
            conversation.lastReadSeq = req.seq
            conversation.lastReadAt = req.createdAt || new Date()
        }
        this.store.updateConversation(conversation)
        this.onConversationUpdated(conversation)
    }

    _addPendingToStore(req) {
        const store = this.store.getMessageStore(req.topicId)

        let logItem = Object.assign(new ChatLog(), req)
        logItem.attendee = req.attendee
        logItem.senderId = this.myId
        logItem.isSentByMe = true
        logItem.status = LogStatusSending
        Object.defineProperty(logItem, 'sender', {
            get: async () => {
                return await this.getUser(req.attendee) || req.attendeeProfile
            }
        })

        logItem.createdAt = formatDate(req.createdAt || new Date())
        logItem.updatedAt = formatDate(req.createdAt || new Date())
        store.updateMessages([logItem])
        return logItem
    }
    /**
     * Guest login
     * @param {Object} params
     * @param {String} params.guestId
     * @param {Object} params.extra
     */
    async guestLogin({ guestId, extra }) {
        return await this.services.guestLogin(guestId, true, extra)
    }
    /**
     * Login with username and password
     * @param {Object} params
     * @param {String} params.username
     * @param {String} params.password
     * @param {Boolean} [params.remember]
     * @returns {User}
     */
    async login({ username, password, remember }) {
        return await this.services.login(username, password, remember)
    }
    async logout() {
        return await this.services.logout()
    }
    /**
     * Login with cached token
     * @param {Object} params
     * @param {String} params.username
     * @param {String} params.token
     * @returns {User}
     */
    async loginWithToken({ username, token }) {
        if (!token) {
            throw new Error('token not found')
        }

        if (!username) {
            throw new Error('username not found')
        }

        return await this.services.loginWithToken(username, token)
    }
    /**
     * Start syncing conversation list
     * @param {Number} limit - maximum number of conversations to fetch per request
     * @param {String} category - optional category filter for conversations
     * @returns {Promise} resolves when the sync completes
     */
    beginSyncConversations(limit, category) {
        let count = 0

        // incremental cursors, persisted in the store:
        // - updatedAt: conversations updated after this time
        // - lastRemovedAt: conversations removed after this time
        const cursor = this.store.lastSyncConversation
        let syncAt = cursor && cursor.updatedAt
        let lastRemovedAt = cursor && cursor.lastRemovedAt

        for (let id in this.store.conversations) {
            this.onConversationUpdated(this.store.conversations[id])
        }

        let doSync = async () => {
            let resp = await this.services.getChatList(syncAt, limit || 100, category, lastRemovedAt)
            let { items, removed, hasMore } = resp
            // the server returns the cursor as `lastUpdatedAt` (fall back to
            // `updatedAt` for older servers)
            const nextUpdatedAt = resp.lastUpdatedAt || resp.updatedAt
            const nextLastRemovedAt = resp.lastRemovedAt || lastRemovedAt

            // conversations soft-deleted on the server or on another device
            if (removed && removed.length > 0) {
                for (let idx = 0; idx < removed.length; idx++) {
                    const topicId = typeof removed[idx] === 'string' ? removed[idx] : removed[idx]?.topicId
                    if (!topicId) {
                        continue
                    }
                    this.store.removeConversation(topicId)
                    this.onConversationRemoved(topicId)
                }
            }

            if (items && items.length > 0) {
                for (let idx = 0; idx < items.length; idx++) {
                    // Use server-side unreadCount if available, otherwise calculate locally
                    if (items[idx].unreadCount !== undefined) {
                        items[idx].unread = items[idx].unreadCount
                    } else {
                        const lastMessageSeq = items[idx].lastMessageSeq || items[idx].lastSeq
                        let unread = lastMessageSeq - items[idx].lastReadSeq
                        if (unread < 0) {
                            unread = 0
                        }
                        items[idx].unread = unread
                    }
                    let conversation = await Object.assign(new Conversation(), items[idx]).build(this);
                    this.store.updateConversation(conversation)
                    this.onConversationUpdated(conversation)
                }
                count += items.length
            }

            // advance the cursors
            const cursorAdvanced = nextUpdatedAt && nextUpdatedAt !== syncAt
            syncAt = nextUpdatedAt || syncAt
            lastRemovedAt = nextLastRemovedAt
            // stop if the server reports more pages but the cursor did not
            // advance, otherwise the same page would be fetched forever
            if (hasMore && cursorAdvanced) {
                await doSync()
            }
        }
        return doSync().then(() => {
            this.store.lastSyncConversation = { updatedAt: syncAt, lastRemovedAt }
            logger.debug('sync conversations done count:', count)
        })
    }
    /**
     * Sync chat logs
     * @param {Object} params
     * @param {String} params.topicId
     * @param {Number} params.lastSeq
     * @param {Number} params.limit
     * @returns {Object} { logs, hasMore }
     * */
    async syncChatlogs({ topicId, lastSeq, limit }) {
        let conversation = await this.getConversation(topicId)
        if (!conversation) {
            throw new Error('conversation not found')
        }
        let msgStore = this.store.getMessageStore(conversation.topicId)
        return await msgStore.getMessages(lastSeq || conversation.lastSeq, limit)
    }

    /**
     * Get the current user's userId, return empty if not logged in
     * @returns {String} userId
     */
    get myId() {
        return this.services.myId || ''
    }
    /**
     * Get the current user's token, return empty if not logged in
     */
    get token() {
        return this.services.authToken || ''
    }

    /**
     * Get the number of topic applications
     * @returns {Number}
     */
    get topicsKnockCount() { }
    /**
     * Get the number of conversations
     * @returns {Number}
     */
    get conversationsCount() { }

    /**
     * Initiate a one-on-one chat request
     * @param {User} user
     * @returns {Conversation} conversation info, may be null if request fails
     */
    async tryChatWithUser(user) {
        let topic = await this.services.chatWithUser(user.id)
        if (!topic) {
            return
        }
        let conversation = await Conversation.fromTopic(topic).build(this)
        if (conversation.unread > 0) {
            this.doRead({ topicId: conversation.topicId, lastSeq: conversation.lastSeq }).then()
        }
        if (!conversation.name && !conversation.multiple) {
            conversation.name = user.displayName
        }
        this.onConversationUpdated(conversation)
        return conversation
    }

    /**
     * Delete a conversation, this will sync to the server
     * @param {String} topicId
     * @throws {Exception} if the conversation does not exist
     */
    async removeConversation(topicId) {
        let resp = await this.services.removeChat(topicId)
        this.store.removeConversation(topicId)
        this.onConversationRemoved(topicId)
        return resp
    }

    /**
     * Pin or unpin a conversation
     * @param {String} topicId
     * @param {Boolean} sticky
     * @throws {Exception} if the conversation does not exist
     */
    async setConversationSticky(topicId) { }
    /**
     * Mark a conversation as read
     * @param {Conversation} conversation
     * @throws {Exception} if the conversation does not exist
     */
    async setConversationRead(conversation) {
        if (conversation.unread > 0) {
            conversation.unread = 0
            conversation.lastReadSeq = conversation.lastSeq || conversation.lastReadSeq
            this.store.updateConversation(conversation)
            await this.doRead({ topicId: conversation.topicId, lastSeq: conversation.lastSeq })
        }
    }

    /**
     * Mark a conversation as unread
     * @param {String} topicId
     * @throws {Exception} if the conversation does not exist
     */
    async markConversationUnread(topicId) {
        let conversation = await this.getConversation(topicId)
        if (conversation && conversation.unread === 0) {
            conversation.unread = 1
            this.store.updateConversation(conversation)
            this.onConversationUpdated(conversation)
        }
        await this.services.markConversationUnread(topicId)
    }

    /**
     * Get detailed chat information
     * @param {String} topicId
     * @returns {Topic} detailed chat information
     */
    async getTopic(topicId) {
        return await this.store.getTopic(topicId)
    }
    /**
     * Get conversation information
     * @param {String} topicId
     * @returns {Conversation} conversation info
     */
    async getConversation(topicId) {
        return await this.store.getConversation(topicId)
    }
    /**
     * Get topic admin information
     * @param {String} topicId
     * @returns {Array<User>} list of admins
     * */
    async getTopicAdmins(topicId) {
        let topic = await this.getTopic(topicId)
        if (topic) {
            return await Promise.all(topic.admins.map((id) => this.getUser(id)))
        }
    }

    /**
     * Create a topic chat, at least 3 people are required, can be restricted on the server
     * @param {Object} params
     * @param {String} params.name
     * @param {String} params.icon http address, needs to be synthesized on the client side, if empty, the server will generate automatically
     * @param {Array<String>} params.members participant ids
     * @param {String} params.kind topic kind
     * */
    async createTopic({ name, icon, members, kind }) {
        return await this.services.createTopic(name, icon, members, kind)
    }

    /**
     * Sync topic member information
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.updatedAt
     * @param {String} params.limit
     * @returns {Array<User>} list of topic members
     * */
    async getTopicMembers({ topicId, updatedAt, limit }) {
        return await this.services.syncTopicMembers(topicId, updatedAt, limit)
    }

    /**
     * Update topic information
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.name
     * @param {String} params.icon
     * @param {String} params.kind
     * */
    async updateTopic({ topicId, name, icon, kind }) {
        return await this.services.updateTopic(topicId, name, icon, kind)
    }
    /**
     * Update topic notice
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.text
     * */
    async updateTopicNotice({ topicId, text }) {
        return await this.services.updateTopicNotice(topicId, text)
    }

    /**
     * Mute the entire topic, if duration is empty, unmute
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.duration format is 1h, 1d, 1w, 1m, 1y, empty means unmute
     * */
    async silentTopic({ topicId, duration }) {
        return await this.services.silentTopic(topicId, duration)
    }

    /**
     * Mute a member, if duration is empty, unmute
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.userId
     * @param {String} params.duration format is 1h, 1d, 1w, 1m, 1y, empty means unmute
     * */
    async silentTopicMember({ topicId, userId, duration }) {
        return await this.services.silentTopicMember(topicId, userId, duration)
    }

    /**
     * Add an admin
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.userId
     * */
    addTopicAdmin({ topicId, userId }) { }
    /**
     * Remove an admin
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.userId
     * */
    removeTopicAdmin({ topicId, userId }) { }
    /**
     * Transfer topic ownership
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.userId
     * */
    transferTopic({ topicId, userId }) { }
    /**
     * Leave topic chat, owner cannot leave, only disband
     * @param {String} topicId
     * */
    quitTopic(topicId) { }
    /**
     * Disband topic chat
     * @param {String} topicId
     * */
    async dismissTopic(topicId) {
        return await this.services.dismissTopic(topicId)
    }

    /**
     * Apply to join topic chat
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.source
     * @param {String} params.message
     * @param {String} params.memo
     * */
    joinTopic({ topicId, source, message, memo }) {
        return this.services.joinTopic(topicId, source, message, memo)
    }

    /**
     * Accept topic chat join request
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.userId
     * */
    acceptTopicJoin({ topicId, userId }) { }
    /**
     * Decline topic chat join request, only admins can operate
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.userId
     * @param {String} params.message reason
     * */
    declineTopicJoin({ topicId, userId, message }) { }
    /**
     * Invite to join topic chat
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.userId
     */
    inviteTopicMember({ topicId, userId }) { }
    /**
     * Remove topic member
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.userId
     * */
    async removeTopicMember({ topicId, userId }) {
        return await this.services.removeTopicMember(topicId, userId)
    }

    /**
     * Set/unset topic do not disturb
     * @param {Object} params
     * @param {String} params.topicId
     * @param {Boolean} params.boolean
     * */
    setTopicMute({ topicId, boolean }) { }
    /**
     * Clear chat history, whether to sync to the server
     * @param {Object} params
     * @param {String} params.topicId
     * @param {Boolean} params.sync whether to sync to the server, invalid for topic chat
     * */
    cleanTopicHistory({ topicId, sync }) { }
    /**
     * Delete a single message, whether to sync to the server
     * @param {Object} params
     * @param {String} params.topicId
     * @param {String} params.chatId
     * @param {Boolean} params.sync whether to sync to the server, invalid for topic chat
     */
    deleteMessage({ topicId, chatId, sync }) {
        this.store.getMessageStore(topicId).deleteMessage(chatId)
        return this.services.deleteMessage(topicId, chatId)
    }

    /**
     * Get detailed information of a user, return undefined if user does not exist
     * @param {String} userId
     * @return {Array<User>} user information
     **/
    async getUser(userId) {
        return this.store.getUser(userId)
    }

    /**
     * Create a topic
     * @param {Object} params
     * @param {String} params.userId
     * @param {String} params.source
     * @param {String} params.message
     * @param {String} params.memo
     * @returns {Promise<*>}
     */
    async chatWithUser({ userId, source, message, memo }) {
        return await this.services.chatWithUser(userId, source, message, memo)
    }

    /**
     * Contact application list
     * @param {String}
     * @returns {Array<User>} contact list
     * */
    async getKnocks() {
        return await this.services.listFriendApply()
    }

    /**
     * Set contact remark
     * @param {Object} params
     * @param {String} params.userId
     * @param {String} params.remark
     */
    setUserRemark({ userId, remark }) { }
    /**
     * Set/unset contact star
     * @param {Object} params
     * @param {String} params.userId
     * @param {Boolean} params.star
     */
    setUserStar({ userId, star }) { }
    /**
     * Set/unset contact blacklist
     * @param {Object} params
     * @param {String} params.userId
     * @param {Boolean} params.blocked
     * */
    async setUserBlock({ userId, blocked }) {
        if (blocked) {
            return await this.services.setBlocked(userId)
        } else {
            return await this.services.unsetBlocked(userId)
        }
    }

    /**
     * Set allow chat with user
     * @param {Object} params
     * @param {String} params.userId
     * */
    async allowChatWithUser({ userId }) {
        return await this.services.allowChatWithUser(userId)
    }

    /**
     * 
     * @param {Object} params
     * @param {File} params.file file object
     * @param {String} params.topicId whether the file is uploaded in a topic chat
     * @param {Boolean} params.isPrivate whether it is a private file
     * @returns {UploadResult} upload result
     */
    async uploadFile({ file, topicId, isPrivate }) {
        return await this.services.uploadFile(file, topicId, isPrivate)
    }
}
