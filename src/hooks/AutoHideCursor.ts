import { useEffect, useRef } from "react"

/** 
 * Sử dụng để tạm ẩn con trỏ chuột trong ứng dụng.
 * @param delay Thời gian (ms) sau khi không có hoạt động chuột thì ẩn con trỏ. Mặc định là 3000ms.
 * @example
 * ```
 * function App() {
 *      useAutoHideCursor(2000)
 *      // ...
 * }
 * ```
*/
export default function useAutoHideCursor(delay: number = 3000) {
    const timer = useRef<number | null>(null)
    const cursorStyle = useRef<string | null>(null)

    useEffect(() => {
        function showCursor() {
            document.body.style.cursor = cursorStyle.current
                ? cursorStyle.current
                : "default"

            if (timer.current) {
                clearTimeout(timer.current)
            }

            timer.current = window.setTimeout(() => {
                cursorStyle.current = document.body.style.cursor
                document.body.style.cursor = "none"
            }, delay)
        }

        window.addEventListener("mousemove", showCursor)

        // Khởi động timer ngay khi vào trang
        showCursor()

        return () => {
            window.removeEventListener("mousemove", showCursor)

            if (timer.current) {
                clearTimeout(timer.current)
            }

            document.body.style.cursor = cursorStyle.current
                ? cursorStyle.current
                : "default"
        }
    }, [delay])
}