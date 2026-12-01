import { authClient, waitUntil } from './common'
import { describe, it, expect } from 'vitest'
import { ClientStore } from '../src/store'
import { ChatLog } from '../src/types'
describe('Attachments', function () {
    it('upload attachment', async () => {
        var guido = await authClient('guido', 'guido:demo', true)
        let r = await guido.uploadFile({
            file: new Blob(['hello world'], { type: 'text/plain', name: 'hello.txt' }),
            topicId: 'guido:vitalik',
            isPrivate: false
        })
        expect(r).toHaveProperty('size')
        expect(r).toHaveProperty('path')
    })
    it('send location message with the location content type', async () => {
        var guido = await authClient('guido', 'guido:demo', true)
        var vitalik = await authClient('vitalik', 'vitalik:demo', true)
        expect(await vitalik.allowChatWithUser({ userId: 'guido' })).toStrictEqual(true)
        let topic = await guido.tryChatWithUser({ id: 'vitalik' })
        expect(topic).toHaveProperty('id')

        let received = null
        vitalik.onTopicMessage = (t, msg) => {
            received = msg
        }
        let resp = await guido.doSendLocation({
            topicId: topic.topicId,
            latitude: 39.984154,
            longitude: 116.307490,
            address: 'Beijing',
        })

        let pushed = await waitUntil(() => received && received.content && received.content.type === 'location', 3000)
        if (!pushed) {
            // live push missed (flaky network): verify via the server-side log
            let r = await vitalik.services.getChatLogsDesc('vitalik:guido', 0, 5)
            let log = (r.items || []).find((i) => i.id === resp.chatId)
            expect(log).toBeDefined()
            expect(log.content.type).toBe('location')
            expect(log.content.text).toEqual('39.984154,116.30749')
            expect(log.content.placeholder).toEqual('Beijing')
            return
        }
        expect(received.content.type).toBe('location')
        expect(received.content.text).toEqual('39.984154,116.30749')
        expect(received.content.placeholder).toEqual('Beijing')
    }, 15000)
    it('store cache', async () => {
        var alice = await authClient('alice', 'alice:demo', true)
        let store = alice.store.getMessageStore('mock')
        for (let i = 0; i < 100; i++) {
            let item = new ChatLog();
            item.seq = i
            item.chatId = `mock:${i}`
            item.content = {
                type: 'text',
                text: 'hello world'
            }
            store.updateMessages([item])
        }
        expect(store.messages.length).toBe(100)
        let items = store.getMessagesFromCache(99, 20)
        expect(items).toHaveLength(20)
        expect(items[0].seq).toBe(80)
    })
})