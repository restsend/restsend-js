import { authClient, waitUntil } from './common'
import { describe, it, expect } from 'vitest'

describe('Connection states', function () {
    it('connect and shutdown', async () => {
        var vitalik = await authClient('guido', 'guido:demo', true)
        vitalik.shutdown()
        expect(await waitUntil(() => {
            return vitalik.status === 'disconnected'
        })).toBe(true)
    })

    it('keepalive probes keep the connection alive', async () => {
        var guido = await authClient('guido', 'guido:demo', true)
        // restart the connection with short intervals so several probe/pong
        // cycles fit into this test
        guido.ws.close()
        expect(await waitUntil(() => guido.status === 'disconnected', 3000)).toBe(true)
        guido.keepaliveInterval = 150
        guido.pingTimeout = 100
        await guido.connect()
        expect(await waitUntil(() => guido.status === 'connected', 3000)).toBe(true)

        let pingCount = 0
        const ws = guido.ws
        const origSend = ws.send.bind(ws)
        ws.send = (data) => {
            try {
                if (JSON.parse(data).type === 'ping') pingCount++
            } catch (e) { /* ignore non-json frames */ }
            return origSend(data)
        }

        // run through several probe cycles against the real server: the pongs
        // must keep the connection alive without any ping failure
        let pingFailed = 0
        guido.onPingFailed = () => pingFailed++
        await new Promise((resolve) => setTimeout(resolve, 800))

        expect(pingCount).toBeGreaterThanOrEqual(2)
        expect(guido.status).toBe('connected')
        expect(guido.pingMiss).toBe(0)
        expect(pingFailed).toBe(0)
        guido.shutdown()
    }, 15000)

    it('send text message', async () => {
        var guido = await authClient('guido', 'guido:demo', true)
        var vitalik = await authClient('vitalik', 'vitalik:demo', true)
        expect(await vitalik.allowChatWithUser({ userId: 'guido' })).toStrictEqual(true)
        let topic = await guido.tryChatWithUser({ id: 'vitalik' })
        expect(topic).toHaveProperty('id')
        let received = false

        vitalik.onTopicMessage = (topic, msg) => {
            received = true
            expect(topic.id).toEqual('vitalik:guido')
            expect(topic.ownerId).toEqual('vitalik')
            expect(topic.attendee).toEqual('guido')

            expect(msg.topicId).toEqual(topic.id)
            expect(msg.attendee).toEqual('guido')
            expect(msg.content).toHaveProperty('type')
            expect(msg.content).toHaveProperty('text')
            expect(msg.content.text).toEqual('hello from unittest')
            return { code: 200, hasRead: true }
        }

        guido.onTopicMessage = (topic, msg) => {
            expect(topic.id).toEqual('guido:vitalik')
            expect(topic.ownerId).toEqual('guido')
            expect(topic.attendee).toEqual('vitalik')
            expect(msg.topicId).toEqual(topic.id)
            expect(msg.attendee).toEqual('guido')
            if (msg.content.type === 'text') {
                expect(msg.content.text).toEqual('hello from unittest')
            } else if (msg.content.type === 'conversation.update') {
                // Handle conversation updates (e.g., markUnread)
                expect(msg.content.unreadable).toBe(true)
            } else {
                expect(msg.content.type).toEqual('topic.join')
            }
            return { code: 200, hasRead: false }
        }
        await guido.doSendText({ topicId: topic.topicId, text: 'hello from unittest' })
        expect(await waitUntil(() => {
            return received
        })).toBe(true)
    })

    it('send topic message', async () => {
        var guido = await authClient('guido', 'guido:demo', true)
    })
})
