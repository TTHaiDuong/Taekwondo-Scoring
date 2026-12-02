import { spawn, ChildProcessWithoutNullStreams, execSync } from "child_process"
import open from "open"
import path from "path"
import fs from "fs"
import net from "net"

function waitForPort(
    port: number | string,
    host = "localhost",
    timeoutMs = 30000,
    intervalMs = 500
): Promise<void> {
    return new Promise((resolve, reject) => {
        const startTime = Date.now()

        const check = () => {
            const socket = net.createConnection(
                {
                    host,
                    port: Number(port),
                },
                () => {
                    socket.destroy()
                    resolve()
                }
            )

            socket.on("error", () => {
                socket.destroy()

                if (Date.now() - startTime >= timeoutMs) {
                    reject(
                        new Error(
                            `Timeout: port ${port} không mở sau ${timeoutMs}ms`
                        )
                    )
                    return
                }

                setTimeout(check, intervalMs)
            })
        }

        check()
    })
}

function killOldCloudflared() {
    try {
        execSync("taskkill /F /IM cloudflared.exe", { stdio: "ignore" })
        console.log("Đã kill cloudflared cũ")
    } catch {
        console.log("Không có cloudflared cũ đang chạy")
    }
}

function startCloudflareTunnel(
    port: number | string,
    timeoutMs = 20000
): Promise<{ url: string; process: ChildProcessWithoutNullStreams }> {
    return new Promise((resolve, reject) => {
        const cloudflared = spawn(
            ".\\tunnel\\cloudflared.exe",
            [
                "tunnel",
                "--protocol",
                "http2",
                "--url",
                `http://localhost:${port}`,
            ],
            { cwd: process.cwd(), windowsHide: true }
        )

        let resolved = false

        const timer = setTimeout(() => {
            if (!resolved) {
                resolved = true
                cloudflared.kill()
                reject(new Error(`Timeout: không lấy được URL cho port ${port}`))
            }
        }, timeoutMs)

        const handleOutput = (data: Buffer) => {
            const output = data.toString()
            console.log(`[cloudflared:${port}]`, output)

            const match = output.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/)
            if (match && !resolved) {
                resolved = true
                clearTimeout(timer)
                resolve({ url: match[0], process: cloudflared })
            }
        }

        cloudflared.stdout.on("data", handleOutput)
        cloudflared.stderr.on("data", handleOutput)

        cloudflared.on("error", (error) => {
            if (!resolved) {
                resolved = true
                clearTimeout(timer)
                reject(error)
            }
        })

        cloudflared.on("exit", (code) => {
            if (!resolved) {
                resolved = true
                clearTimeout(timer)
                reject(new Error(`cloudflared thoát trước khi có URL. Code: ${code}`))
            }
        })
    })
}

function cleanupAndExit() {
    console.log("Đang dọn dẹp tiến trình cloudflared...")
    for (const p of runningProcesses) {
        p.kill()
    }
    // Fallback: đảm bảo diệt sạch trên Windows dù kill() ở trên có tác dụng hay không
    killOldCloudflared()
    process.exit()
}

function writeTunnelInfo(data: { nextTunnelUrl: string; serverTunnelUrl: string }) {
    const filePath = path.resolve(process.cwd(), "tunnel-info.json")
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2))
    console.log("Đã ghi tunnel-info.json")
}

async function main() {
    try {
        killOldCloudflared()

        const nextPort = process.env.NEXT_PORT || 3000;
        const serverPort = process.env.SERVER_PORT || 3001;

        console.log(`Đang chờ port ${nextPort}...`)
        console.log(`Đang chờ port ${serverPort}...`)

        await Promise.all([
            waitForPort(nextPort),
            waitForPort(serverPort),
        ])

        console.log(`Port ${nextPort} đã sẵn sàng`)
        console.log(`Port ${serverPort} đã sẵn sàng`)

        const [next, server] = await Promise.all([
            startCloudflareTunnel(nextPort),
            startCloudflareTunnel(serverPort),
        ])

        runningProcesses.push(next.process, server.process)

        console.log("=================================")
        console.log("Cloudflare Next URL:", next.url)
        console.log("Cloudflare Server URL:", server.url)
        console.log("=================================")

        writeTunnelInfo({
            nextTunnelUrl: next.url,
            serverTunnelUrl: server.url,
        })

        // Mở localhost:3000/share với query chứa tunnel url
        const shareUrl = `http://localhost:3000/share?tunnel=${encodeURIComponent(next.url)}`
        console.log("Đang mở:", shareUrl)
        await open(shareUrl)

    } catch (error) {
        console.error("Failed to start Cloudflare Tunnel:", error)
        cleanupAndExit()
    }
}

// Theo dõi các process đã spawn để dọn dẹp khi thoát
const runningProcesses: ChildProcessWithoutNullStreams[] = []

process.on("SIGINT", cleanupAndExit)   // Ctrl+C
process.on("SIGTERM", cleanupAndExit)
process.on("exit", () => {
    for (const p of runningProcesses) p.kill()
})

main()