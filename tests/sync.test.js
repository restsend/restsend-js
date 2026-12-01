import { describe, it, expect } from 'vitest'
import { Client } from '../src/client'
import { Conversation } from '../src/types'

function makeConv(topicId, fields = {}) {
    return Object.assign({
        topicId,
        lastSeq: 5,
        lastReadSeq: 3,
        unreadCount: 2,
        attendee: 'b',
        multiple: false,
    }, fields)
}

describe('conversation sync cursor', function () {
    it('advances the cursor via lastUpdatedAt and stops when done', async () => {
        const client = new Client('https://example.com')
        const calls = []
        const pages = [
            { total: 3, hasMore: true, items: [makeConv('a:b')], lastUpdatedAt: '2026-11-01T00:00:00Z' },
            { total: 3, hasMore: false, items: [makeConv('c:d'), makeConv('e:f')], lastUpdatedAt: '2026-11-02T00:00:00Z' },
        ]
        client.services.getChatList = async (updatedAt, limit, category, lastRemovedAt) => {
            calls.push({ updatedAt, limit, category, lastRemovedAt })
            return pages[calls.length - 1]
        }

        await client.beginSyncConversations(2)

        expect(calls.length).toBe(2)
        expect(calls[0].updatedAt).toBeUndefined()
        // the second page must continue from the first page's lastUpdatedAt
        expect(calls[1].updatedAt).toBe('2026-11-01T00:00:00Z')
        expect(calls[1].limit).toBe(2)
        expect(client.store.lastSyncConversation).toEqual({
            updatedAt: '2026-11-02T00:00:00Z',
            lastRemovedAt: undefined,
        })
        expect(Object.keys(client.store.conversations).sort()).toEqual(['a:b', 'c:d', 'e:f'])
    })

    it('processes removed[] and carries the lastRemovedAt cursor', async () => {
        const client = new Client('https://example.com')
        const calls = []
        const removedCalls = []
        client.onConversationRemoved = (topicId) => removedCalls.push(topicId)
        const pages = [
            { hasMore: true, items: [makeConv('a:b'), makeConv('x:y')], lastUpdatedAt: 'T1', lastRemovedAt: 'R1' },
            {
                hasMore: false,
                items: [makeConv('c:d')],
                removed: ['x:y', { topicId: 'legacy:1' }], // string[] and legacy object shape
                lastUpdatedAt: 'T2',
                lastRemovedAt: 'R2',
            },
        ]
        client.services.getChatList = async (updatedAt, limit, category, lastRemovedAt) => {
            calls.push({ updatedAt, lastRemovedAt })
            return pages[calls.length - 1]
        }

        await client.beginSyncConversations()

        expect(calls[1].lastRemovedAt).toBe('R1')
        // removed conversations are gone from the local store
        expect(client.store.conversations['x:y']).toBeUndefined()
        expect(client.store.conversations['legacy:1']).toBeUndefined()
        expect(removedCalls.sort()).toEqual(['legacy:1', 'x:y'])
        expect(client.store.lastSyncConversation).toEqual({ updatedAt: 'T2', lastRemovedAt: 'R2' })
    })

    it('stops when the server keeps hasMore but the cursor does not advance', async () => {
        const client = new Client('https://example.com')
        let calls = 0
        client.services.getChatList = async () => {
            calls++
            return { hasMore: true, items: [], lastUpdatedAt: 'SAME' }
        }

        await client.beginSyncConversations()

        // second page returns the same cursor -> the loop must terminate
        expect(calls).toBe(2)
    })
})

describe('read marker', function () {
    it('setConversationRead sends the read frame with lastSeq', async () => {
        const client = new Client('https://example.com')
        const sent = []
        client.doSendRequest = async (req) => {
            sent.push(req)
            return req
        }

        const conversation = new Conversation()
        conversation.topicId = 'a:b'
        conversation.lastSeq = 42
        conversation.unread = 3
        client.store.updateConversation(conversation)

        await client.setConversationRead(conversation)

        expect(sent).toHaveLength(1)
        expect(sent[0].type).toBe('read')
        expect(sent[0].topicId).toBe('a:b')
        expect(sent[0].seq).toBe(42)
        expect(conversation.unread).toBe(0)
    })

    it('_onRead persists the read marker from another device', async () => {
        const client = new Client('https://example.com')
        client.services.getConversation = async () => ({ topicId: 'a:b', unread: 5, lastReadSeq: 0, lastSeq: 10 })

        await client._onRead('a:b', 'me', { seq: 8 })

        const conv = client.store.conversations['a:b']
        expect(conv).toBeDefined()
        expect(conv.unread).toBe(0)
        expect(conv.lastReadSeq).toBe(8)
    })
})
