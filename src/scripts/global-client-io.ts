"use client"
import { useEffect, useState } from "react"
import { io, Socket } from "socket.io-client"

let socket: Socket | null = null
let authToken: string | null = null

async function resolveServerUrl(): Promise<string> {
    try {
        const res = await fetch("/api/tunnel-info", { cache: "no-store" })
        if (res.ok) {
            const data = await res.json()
            if (data.serverTunnelUrl) {
                return data.serverTunnelUrl
            }
        }
    } catch {
        // fallback nếu API lỗi hoặc chưa có tunnel-info.json
    }

    // Fallback: dùng localhost + port khi không có tunnel (dev thường)
    const proto = window.location.protocol
    const host = window.location.hostname
    const port = proto === "https:" ? "" : `:${process.env.NEXT_PUBLIC_SERVER_PORT || "3001"}`
    return `${proto}//${host}${port}`
}

/** Nhận đối tượng Socket (Singleton) — async vì cần fetch tunnel URL trước */
async function getSingletonSocket(): Promise<Socket> {
    if (!socket) {
        const url = await resolveServerUrl()

        socket = io(url, {
            path: "/api/socket.io",
            transports: ["websocket"],
            auth: (cb) => cb({ token: authToken }),
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
        })
    }
    return socket
}

export default function useSocket() {
    const [socket, setSocket] = useState<Socket | null>(null)

    useEffect(() => {
        let active = true
        getSingletonSocket().then((s) => {
            if (active) setSocket(s)
        })
        return () => { active = false }
    }, [])

    return socket
}

/** Lưu JWT token nhận được từ server sau court:create */
export function setAuthToken(token: string) {
    authToken = token
    if (socket) {
        (socket as any).auth = { token }
    }
}