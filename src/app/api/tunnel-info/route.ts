import { NextResponse } from "next/server"
import fs from "fs"
import path from "path"

export async function GET() {
    try {
        const filePath = path.resolve(process.cwd(), "tunnel-info.json")
        const raw = fs.readFileSync(filePath, "utf8")
        const data = JSON.parse(raw)

        return NextResponse.json(data)
    } catch {
        return NextResponse.json(
            { nextTunnelUrl: null, serverTunnelUrl: null },
            { status: 404 }
        )
    }
}