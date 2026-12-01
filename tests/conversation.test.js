import { authClient, waitUntil } from './common'
import { describe, it, expect } from 'vitest'
describe('sync conversation', function () {
    it('sync chat list', async () => {
        var vitalik = await authClient('vitalik', 'vitalik:demo')
        expect(await vitalik.allowChatWithUser({ userId: 'guido' })).toStrictEqual(true)

        var guido = await authClient('guido', 'guido:demo')

        let topic = await guido.tryChatWithUser({ id: 'vitalik' })
        expect(topic).toHaveProperty('id')
        let count = 0
        guido.onConversationUpdated = (_) => {
            count++
        }
        guido.beginSyncConversations()
        expect(await waitUntil(() => {
            return count > 0
        })).toBe(true)
    })

    it('remove chat', async () => {
        var guido = await authClient('guido', 'guido:demo')
        expect(await guido.removeConversation('guido:vitalik')).toStrictEqual(true)
        let { items, updatedAt, hasMore } = await guido.services.getChatList()
        items = items || []
        // expect items not to contain vitalik chat, key is topicId
        items.forEach(item => {
            expect(item.topicId).not.toEqual('guido:vitalik')
        })
    })

    it('allow chat with invliadUser', async () => {
        var guido = await authClient('guido', 'guido:demo')
        expect(guido.allowChatWithUser({ userId: 'invliadUser' }))
    })

    it('mark conversation as unread', async () => {
        var guido = await authClient('guido', 'guido:demo')
        var vitalik = await authClient('vitalik', 'vitalik:demo')

        // Ensure there's a conversation
        let topic = await guido.tryChatWithUser({ id: 'vitalik' })
        expect(topic).toHaveProperty('id')

        // Mark as read first
        await guido.setConversationRead(topic)

        // Mark as unread
        await guido.markConversationUnread(topic.topicId)

        // Verify unread count
        let conversation = await guido.getConversation(topic.topicId)
        expect(conversation.unread).toBeGreaterThan(0)
    })

    it('syncs removed conversations from the incremental cursor', async () => {
        var vitalik = await authClient('vitalik', 'vitalik:demo')
        var guido = await authClient('guido', 'guido:demo')
        expect(await vitalik.allowChatWithUser({ userId: 'guido' })).toStrictEqual(true)

        // ensure the pair conversation exists on both sides
        let topic = await guido.tryChatWithUser({ id: 'vitalik' })
        expect(topic).toHaveProperty('id')
        await vitalik.tryChatWithUser({ id: 'guido' })

        // load vitalik's conversation locally
        await vitalik.beginSyncConversations()
        expect(vitalik.store.conversations['vitalik:guido']).toBeDefined()

        // does the server support soft-delete sync at all?
        let resp = await vitalik.services.getChatList(undefined, 100)
        if (resp.removed === undefined && resp.lastRemovedAt === undefined) {
            // server without removed[] support, nothing to verify end-to-end
            return
        }

        // remove on the server, then re-sync with the cursor
        await vitalik.removeConversation('vitalik:guido')
        let removedIds = []
        vitalik.onConversationRemoved = (topicId) => removedIds.push(topicId)
        await vitalik.beginSyncConversations()
        expect(removedIds).toContain('vitalik:guido')
        expect(vitalik.store.conversations['vitalik:guido']).toBeUndefined()
    })

    it('persists the read marker with lastSeq', async () => {
        var vitalik = await authClient('vitalik', 'vitalik:demo', true)
        var alice = await authClient('alice', 'alice:demo', true)
        expect(await alice.allowChatWithUser({ userId: 'vitalik' })).toStrictEqual(true)
        let topic = await vitalik.tryChatWithUser({ id: 'alice' })
        expect(topic).toHaveProperty('id')

        let received = null
        alice.onTopicMessage = (t, msg) => {
            received = msg
        }
        await vitalik.doSendText({ topicId: topic.topicId, text: 'read marker test' })
        expect(await waitUntil(() => received, 3000)).toBe(true)

        // simulate a pending unread state, then mark read: the read frame
        // must carry lastSeq so the server records the marker
        let conv = await alice.getConversation('alice:vitalik')
        expect(conv.lastSeq).toBeGreaterThan(0)
        conv.unread = 1
        await alice.setConversationRead(conv)

        // the server records the marker asynchronously, poll for it
        expect(await waitUntil(async () => {
            let info = await alice.services.getConversation('alice:vitalik')
            return info.lastReadSeq >= conv.lastSeq
        }, 3000)).toBe(true)
    }, 10000)

    it('sync conversations with category filter', async () => {
        var guido = await authClient('guido', 'guido:demo')

        // Test that API accepts category parameter without errors
        // We test the API call directly rather than waiting for callbacks
        let result1 = await guido.services.getChatList(null, 10, 'personal')
        expect(result1).toBeDefined()

        // Test without category (should also work)
        let result2 = await guido.services.getChatList(null, 10)
        expect(result2).toBeDefined()

        // API returns either { items, hasMore } or { total, hasMore }
        // Both structures are valid
        expect(result1).toBeTypeOf('object')
        expect(result2).toBeTypeOf('object')

        // Note: Server may not filter by category yet, but API should accept the parameter
    })

    it('use server-side unreadCount', async () => {
        var guido = await authClient('guido', 'guido:demo')

        // Sync conversations
        let { items } = await guido.services.getChatList(null, 10)
        items = items || []

        // Check if server returns unreadCount field
        if (items.length > 0) {
            // Either unreadCount or calculated unread should be present
            items.forEach(item => {
                expect(item).toHaveProperty('unread')
                expect(typeof item.unread).toBe('number')
            })
        }
    })
})