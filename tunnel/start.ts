
import { spawn, type ChildProcess } from "child_process"
import net from "net"
import path from "path"
import fs from "fs"
import open from "open"

// ============================================================
// CONFIGURATION
// ============================================================

const ROOT_DIR = process.cwd()

const NEXT_PORT = Number(process.env.NEXT_PORT ?? 3000)
const SERVER_PORT = Number(process.env.SERVER_PORT ?? 3001)

const CLOUDFLARED_PATH = path.resolve(
    ROOT_DIR,
    "tunnel",
    "cloudflared.exe"
)

const TUNNEL_INFO_PATH = path.resolve(
    ROOT_DIR,
    "tunnel-info.json"
)

const RESTART_DELAY_MS = 5000
const MAX_RESTART_DELAY_MS = 60_000

const STARTUP_TIMEOUT_MS = 60_000

const PORT_WAIT_TIMEOUT_MS = 120_000
const PORT_CHECK_INTERVAL_MS = 1000

// Health check: kiểm tra URL công khai mỗi 20 giây.
const HEALTH_CHECK_INTERVAL_MS = 20_000
const HEALTH_CHECK_TIMEOUT_MS = 8000

// Chỉ khởi động lại sau 3 lần health check thất bại liên tiếp.
const MAX_HEALTH_FAILURES = 3

const OPEN_SHARE_PAGE =
    process.env.OPEN_SHARE_PAGE !== "false"

const SHARE_PAGE_URL =
    `http://localhost:${NEXT_PORT}/share`

const CLOUDFLARED_URL_REGEX =
    /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/

// ============================================================
// TYPES
// ============================================================

type TunnelName = "next" | "server"

interface TunnelConfig {
    name: TunnelName
    label: string
    port: number
    healthPath: string
}

interface TunnelInfo {
    nextTunnelUrl: string
    serverTunnelUrl: string
    updatedAt: string
}

interface TunnelSessionResult {
    uptime: number
}

const TUNNELS: TunnelConfig[] = [
    {
        name: "next",
        label: "Next.js",
        port: NEXT_PORT,
        healthPath: "/",
    },
    {
        name: "server",
        label: "Express",
        port: SERVER_PORT,
        healthPath: "/",
    },
]

// ============================================================
// STATE
// ============================================================

const activeChildren = new Map<TunnelName, ChildProcess>()

const tunnelInfo: TunnelInfo = {
    nextTunnelUrl: "",
    serverTunnelUrl: "",
    updatedAt: new Date().toISOString(),
}

let shuttingDown = false
let shutdownPromise: Promise<void> | null = null

// Đảm bảo hai tunnel không ghi đè file trạng thái của nhau.
let persistQueue: Promise<void> = Promise.resolve()

// Tránh mở trang chia sẻ nhiều lần với cùng một cặp URL.
let lastOpenedPair = ""

// ============================================================
// LOGGING
// ============================================================

function log(message: string): void {
    console.log(
        `[${new Date().toLocaleTimeString()}] ${message}`
    )
}

function logTunnel(
    config: TunnelConfig,
    message: string
): void {
    log(`[${config.label}] ${message}`)
}

// ============================================================
// UTILITIES
// ============================================================

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms)
    })
}

function getRestartDelay(attempt: number): number {
    return Math.min(
        RESTART_DELAY_MS * Math.pow(2, attempt - 1),
        MAX_RESTART_DELAY_MS
    )
}

function isPortOpen(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = new net.Socket()

        socket.setTimeout(1000)

        socket.once("connect", () => {
            socket.destroy()
            resolve(true)
        })

        socket.once("timeout", () => {
            socket.destroy()
            resolve(false)
        })

        socket.once("error", () => {
            socket.destroy()
            resolve(false)
        })

        socket.connect(port, "127.0.0.1")
    })
}

async function waitForPort(
    name: string,
    port: number
): Promise<void> {
    const startTime = Date.now()

    log(`Đang chờ ${name} tại localhost:${port}...`)

    while (!shuttingDown) {
        if (await isPortOpen(port)) {
            log(`${name} đã sẵn sàng tại port ${port}.`)
            return
        }

        if (Date.now() - startTime >= PORT_WAIT_TIMEOUT_MS) {
            throw new Error(
                `${name} không khởi động trong ${PORT_WAIT_TIMEOUT_MS / 1000
                } giây.`
            )
        }

        await delay(PORT_CHECK_INTERVAL_MS)
    }

    throw new Error("Ứng dụng đang tắt.")
}

// ============================================================
// TUNNEL INFO
// ============================================================

function persistTunnelInfo(): Promise<void> {
    // Cập nhật timestamp trước khi tạo snapshot.
    tunnelInfo.updatedAt = new Date().toISOString()

    const snapshot = JSON.stringify(
        tunnelInfo,
        null,
        4
    )

    persistQueue = persistQueue.then(async () => {
        const tempPath = `${TUNNEL_INFO_PATH}.tmp`

        await fs.promises.writeFile(
            tempPath,
            snapshot,
            "utf8"
        )

        await fs.promises.rename(
            tempPath,
            TUNNEL_INFO_PATH
        )
    })

    return persistQueue
}

async function updateTunnelUrl(
    name: TunnelName,
    url: string
): Promise<void> {
    if (name === "next") {
        tunnelInfo.nextTunnelUrl = url
    } else {
        tunnelInfo.serverTunnelUrl = url
    }

    await persistTunnelInfo()

    log(
        `[Tunnel Info] ${name}: ${url || "Đã xóa URL"}`
    )
}

async function clearTunnelInfo(): Promise<void> {
    tunnelInfo.nextTunnelUrl = ""
    tunnelInfo.serverTunnelUrl = ""

    await persistTunnelInfo()
}

// ============================================================
// SHARE PAGE
// ============================================================

async function openSharePage(): Promise<void> {
    if (!OPEN_SHARE_PAGE) {
        return
    }

    const nextUrl = tunnelInfo.nextTunnelUrl
    const serverUrl = tunnelInfo.serverTunnelUrl

    // Chỉ mở trang khi cả hai tunnel đã có URL.
    if (!nextUrl || !serverUrl) {
        return
    }

    const pair = `${nextUrl}|${serverUrl}`

    if (pair === lastOpenedPair) {
        return
    }

    lastOpenedPair = pair

    const params = new URLSearchParams({
        tunnel: nextUrl,
        nextTunnel: nextUrl,
        serverTunnel: serverUrl,
    })

    const shareUrl =
        `${SHARE_PAGE_URL}?${params.toString()}`

    try {
        await open(shareUrl)

        log(`[Share] Đã mở trang: ${shareUrl}`)
    } catch (error) {
        console.error(
            "[Share] Không thể mở trình duyệt:",
            error
        )

        log(`[Share] Mở thủ công: ${shareUrl}`)
    }
}

// ============================================================
// HEALTH CHECK
// ============================================================

async function checkTunnelHealth(
    config: TunnelConfig,
    tunnelUrl: string
): Promise<boolean> {
    const controller = new AbortController()

    const timeout = setTimeout(() => {
        controller.abort()
    }, HEALTH_CHECK_TIMEOUT_MS)

    try {
        const response = await fetch(
            `${tunnelUrl}${config.healthPath}`,
            {
                method: "GET",
                signal: controller.signal,
                redirect: "manual",
                cache: "no-store",
            }
        )

        // 3xx và 4xx vẫn chứng minh request đã đến được origin.
        // Chỉ coi 5xx là lỗi health check.
        return response.status < 500
    } catch {
        return false
    } finally {
        clearTimeout(timeout)
    }
}

// ============================================================
// CLOUDFLARED SESSION
// ============================================================

async function runTunnelSession(
    config: TunnelConfig
): Promise<TunnelSessionResult> {
    if (shuttingDown) {
        return { uptime: 0 }
    }

    if (!fs.existsSync(CLOUDFLARED_PATH)) {
        throw new Error(
            `Không tìm thấy cloudflared.exe: ${CLOUDFLARED_PATH}`
        )
    }

    logTunnel(
        config,
        `Đang khởi động tunnel đến localhost:${config.port}...`
    )

    const startedAt = Date.now()

    const child = spawn(
        CLOUDFLARED_PATH,
        [
            "tunnel",
            "--protocol",
            "http2",
            "--url",
            `http://127.0.0.1:${config.port}`,
        ],
        {
            cwd: ROOT_DIR,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        }
    )

    activeChildren.set(config.name, child)

    return new Promise<TunnelSessionResult>((resolve) => {
        let settled = false
        let tunnelUrlReceived = false
        let outputBuffer = ""
        let healthFailures = 0
        let healthCheckRunning = false

        let startupTimer: ReturnType<typeof setTimeout> | null = null
        let healthTimer: ReturnType<typeof setInterval> | null = null

        const finish = (): void => {
            if (settled) {
                return
            }

            settled = true

            if (startupTimer) {
                clearTimeout(startupTimer)
                startupTimer = null
            }

            if (healthTimer) {
                clearInterval(healthTimer)
                healthTimer = null
            }

            if (activeChildren.get(config.name) === child) {
                activeChildren.delete(config.name)
            }

            resolve({
                uptime: Date.now() - startedAt,
            })
        }

        const stopSession = (reason: string): void => {
            if (settled || child.exitCode !== null) {
                return
            }

            logTunnel(config, reason)

            child.kill()
        }

        // ----------------------------------------------------
        // OUTPUT
        // ----------------------------------------------------

        const handleOutput = (data: Buffer): void => {
            const output = data.toString("utf8")

            process.stdout.write(
                `[${config.label}] ${output}`
            )

            if (tunnelUrlReceived) {
                return
            }

            outputBuffer = (
                outputBuffer + output
            ).slice(-4096)

            const match = outputBuffer.match(
                CLOUDFLARED_URL_REGEX
            )

            if (!match) {
                return
            }

            tunnelUrlReceived = true

            const tunnelUrl = match[0]

            if (startupTimer) {
                clearTimeout(startupTimer)
                startupTimer = null
            }

            logTunnel(
                config,
                `Đã nhận URL: ${tunnelUrl}`
            )

            void (async () => {
                try {
                    await updateTunnelUrl(
                        config.name,
                        tunnelUrl
                    )

                    if (!shuttingDown) {
                        await openSharePage()
                    }
                } catch (error) {
                    console.error(
                        `[${config.label}] Không thể lưu URL:`,
                        error
                    )
                }
            })()

            // ------------------------------------------------
            // HEALTH MONITOR
            // ------------------------------------------------

            healthTimer = setInterval(() => {
                if (
                    settled ||
                    shuttingDown ||
                    healthCheckRunning
                ) {
                    return
                }

                healthCheckRunning = true

                void (async () => {
                    try {
                        const healthy = await checkTunnelHealth(
                            config,
                            tunnelUrl
                        )

                        if (healthy) {
                            if (healthFailures > 0) {
                                logTunnel(
                                    config,
                                    "Kết nối đã phục hồi."
                                )
                            }

                            healthFailures = 0
                            return
                        }

                        healthFailures++

                        logTunnel(
                            config,
                            `Health check thất bại: ` +
                            `${healthFailures}/${MAX_HEALTH_FAILURES}`
                        )

                        if (
                            healthFailures >= MAX_HEALTH_FAILURES
                        ) {
                            stopSession(
                                "Tunnel không còn truy cập được. " +
                                "Đang yêu cầu khởi động lại."
                            )
                        }
                    } finally {
                        healthCheckRunning = false
                    }
                })()
            }, HEALTH_CHECK_INTERVAL_MS)
        }

        child.stdout?.on("data", handleOutput)
        child.stderr?.on("data", handleOutput)

        // ----------------------------------------------------
        // PROCESS EVENTS
        // ----------------------------------------------------

        child.once("error", (error) => {
            console.error(
                `[${config.label}] Không thể tạo tiến trình:`,
                error
            )

            finish()
        })

        child.once("exit", (code, signal) => {
            if (shuttingDown) {
                logTunnel(config, "Đã dừng theo yêu cầu shutdown.")
            } else {
                logTunnel(
                    config,
                    `Tiến trình đã thoát. Code: ${code}, Signal: ${signal}`
                )
            }

            finish()
        })

        // ----------------------------------------------------
        // STARTUP TIMEOUT
        // ----------------------------------------------------

        startupTimer = setTimeout(() => {
            if (tunnelUrlReceived || shuttingDown) {
                return
            }

            stopSession(
                `Không nhận được URL sau ${STARTUP_TIMEOUT_MS / 1000
                } giây.`
            )
        }, STARTUP_TIMEOUT_MS)
    })
}

// ============================================================
// TUNNEL SUPERVISOR
// ============================================================

async function startTunnelSupervisor(
    config: TunnelConfig
): Promise<void> {
    let restartAttempts = 0

    while (!shuttingDown) {
        try {
            const result = await runTunnelSession(config)

            if (shuttingDown) {
                break
            }

            // Nếu phiên chạy ổn định ít nhất 5 phút,
            // đặt lại số lần restart liên tiếp.
            if (result.uptime >= 5 * 60 * 1000) {
                restartAttempts = 0
            }
        } catch (error) {
            console.error(
                `[${config.label}] Lỗi khởi động tunnel:`,
                error
            )
        }

        if (shuttingDown) {
            break
        }

        // Xóa URL cũ ngay khi phiên kết thúc.
        try {
            await updateTunnelUrl(config.name, "")
        } catch (error) {
            console.error(
                `[${config.label}] Không thể cập nhật trạng thái:`,
                error
            )
        }

        restartAttempts++

        const restartDelay = getRestartDelay(
            restartAttempts
        )

        logTunnel(
            config,
            `Sẽ thử tạo tunnel mới lần ${restartAttempts} ` +
            `sau ${restartDelay / 1000} giây.`
        )

        await delay(restartDelay)
    }
}

// ============================================================
// SHUTDOWN
// ============================================================

async function stopChild(
    name: TunnelName,
    child: ChildProcess
): Promise<void> {
    if (child.exitCode !== null) {
        return
    }

    log(`[${name}] Đang gửi lệnh dừng...`)

    await new Promise<void>((resolve) => {
        let settled = false

        const finish = (): void => {
            if (settled) {
                return
            }

            settled = true
            clearTimeout(timeout)
            resolve()
        }

        child.once("exit", finish)

        // Gửi lệnh dừng ngay, không chờ hết 3 giây mới gửi.
        child.kill()

        // Không để shutdown bị treo vô hạn.
        const timeout = setTimeout(() => {
            log(`[${name}] Hết thời gian chờ tiến trình thoát.`)
            finish()
        }, 5000)
    })
}

async function shutdown(signal: string): Promise<void> {
    if (shutdownPromise) {
        return shutdownPromise
    }

    shuttingDown = true

    shutdownPromise = (async () => {
        log(`Nhận ${signal}. Đang dừng toàn bộ tunnel...`)

        const children = Array.from(
            activeChildren.entries()
        )

        await Promise.all(
            children.map(([name, child]) =>
                stopChild(name, child)
            )
        )

        try {
            // Chờ các thao tác ghi file đang chạy hoàn tất.
            await persistQueue

            await clearTunnelInfo()
        } catch (error) {
            console.error(
                "[Shutdown] Không thể xóa trạng thái tunnel:",
                error
            )
        }

        log("Đã hoàn tất shutdown.")

        process.exitCode = 0
    })()

    return shutdownPromise
}

process.once("SIGINT", () => {
    void shutdown("SIGINT")
})

process.once("SIGTERM", () => {
    void shutdown("SIGTERM")
})

// ============================================================
// MAIN
// ============================================================

async function main(): Promise<void> {
    log("========================================")
    log("       TAEKWONDO SCORING")
    log("       DUAL CLOUDFLARE TUNNEL MANAGER")
    log("========================================")

    log(`Next.js: localhost:${NEXT_PORT}`)
    log(`Express: localhost:${SERVER_PORT}`)

    if (!fs.existsSync(CLOUDFLARED_PATH)) {
        throw new Error(
            `Không tìm thấy cloudflared.exe: ${CLOUDFLARED_PATH}`
        )
    }

    await clearTunnelInfo()

    // Chờ cả hai dịch vụ nội bộ sẵn sàng.
    await Promise.all([
        waitForPort("Next.js", NEXT_PORT),
        waitForPort("Express", SERVER_PORT),
    ])

    if (shuttingDown) {
        return
    }

    log("Các dịch vụ đã sẵn sàng.")
    log("Khởi chạy hai Cloudflare Tunnel độc lập.")

    await Promise.all(
        TUNNELS.map((config) =>
            startTunnelSupervisor(config)
        )
    )
}

main().catch((error) => {
    console.error("[Main] Lỗi không thể phục hồi:", error)
    void shutdown("ERROR")
})
