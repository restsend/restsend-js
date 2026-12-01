import { describe, it, expect } from 'vitest'
import { Connection } from '../src/connection'
import { waitUntil } from './common'

function mockWebSocket() {
    return {
        sent: [],
        closed: false,
        send(data) {
            this.sent.push(JSON.parse(data))
        },
        close(code, reason) {
            if (this.closed) return
            this.closed = true
            if (this.onclose) this.onclose({ code: code || 1000, reason: reason || '' })
        },
        onopen: null,
        onclose: null,
        onerror: null,
        onmessage: null,
    }
}

function pongFrame(content) {
    return JSON.stringify({ type: 'resp', chatId: '', code: 200, content })
}

async function connectMock(conn) {
    conn.newWebSocket = () => mockWebSocket()
    await conn.connect()
    const ws = conn.ws
    ws.onopen()
    return ws
}

describe('Connection heartbeat', function () {
    it('a pong clears the probe and never reaches the response dispatcher', async () => {
        const conn = new Connection('https://example.com')
        conn.keepaliveInterval = 20
        conn.pingTimeout = 30
        const ws = await connectMock(conn)
        // answer every ping with a resp echoing the content, like the server does
        const origSend = ws.send.bind(ws)
        ws.send = (data) => {
            origSend(data)
            const frame = JSON.parse(data)
            if (frame.type === 'ping') {
                ws.onmessage({ data: pongFrame(frame.content) })
            }
        }

        // pongs must be intercepted, not dispatched to _onResponse
        let respHandled = 0
        const origResp = conn.handlers.resp
        conn.handlers.resp = (...args) => {
            respHandled++
            return origResp(...args)
        }

        expect(await waitUntil(() => ws.sent.filter((f) => f.type === 'ping').length >= 3)).toBe(true)
        expect(conn.status).toBe('connected')
        expect(ws.closed).toBe(false)
        expect(conn.pendingPing).toBe(false)
        expect(conn.pingMiss).toBe(0)
        expect(respHandled).toBe(0)
        conn.shutdown()
    })

    it('force-closes the connection after MAX_PING_MISS unanswered pings', async () => {
        const conn = new Connection('https://example.com')
        conn.keepaliveInterval = 20
        conn.pingTimeout = 30
        let pingFailed = 0
        conn.onPingFailed = () => pingFailed++
        const ws = await connectMock(conn)

        // traffic keeps flowing but pongs never come back (half-open link)
        const noise = setInterval(() => {
            if (!ws.closed) ws.onmessage({ data: JSON.stringify({ type: 'nop' }) })
        }, 5)

        // probe -> miss (re-probe) -> miss -> force close
        expect(await waitUntil(() => ws.closed, 2000)).toBe(true)
        clearInterval(noise)
        expect(pingFailed).toBeGreaterThanOrEqual(1)
        expect(conn.status).toBe('disconnected')
        expect(conn.pendingPing).toBe(false)
        expect(conn.pingMiss).toBe(0)
        conn.shutdown()
    })

    it('tolerates a slow pong without a false positive', async () => {
        const conn = new Connection('https://example.com')
        conn.keepaliveInterval = 20
        conn.pingTimeout = 30
        let pingFailed = 0
        conn.onPingFailed = () => pingFailed++
        const ws = await connectMock(conn)
        // pong arrives after the timeout window (40ms > 30ms)
        const origSend = ws.send.bind(ws)
        ws.send = (data) => {
            origSend(data)
            const frame = JSON.parse(data)
            if (frame.type === 'ping') {
                setTimeout(() => {
                    if (!ws.closed) ws.onmessage({ data: pongFrame(frame.content) })
                }, 40)
            }
        }

        await new Promise((resolve) => setTimeout(resolve, 300))
        expect(ws.closed).toBe(false)
        expect(conn.status).toBe('connected')
        // a slow pong costs at most one miss, never two in a row
        expect(pingFailed).toBe(0)
        expect(conn.pingMiss).toBeLessThan(2)
        conn.shutdown()
    })
})
