import { useCallback, useContext, useEffect, useRef, useState } from "react"
import { Camera, ImagePlus, ScanBarcode } from "lucide-react"
import BinaryBitmap from "@zxing/library/esm/core/BinaryBitmap"
import HybridBinarizer from "@zxing/library/esm/core/common/HybridBinarizer"
import EAN13Reader from "@zxing/library/esm/core/oned/EAN13Reader"
import RGBLuminanceSource from "@zxing/library/esm/core/RGBLuminanceSource"
import DecodeHintType from "@zxing/library/esm/core/DecodeHintType"
import { Button, Overlay, SurfaceContext } from "../ui"
import { isbn13 } from "./model"

async function readFile(file: File) {
  if (
    file.size > 32 * 1024 * 1024 ||
    !file.type.startsWith("image/") ||
    file.type === "image/svg+xml"
  )
    throw Error()
  const image = new Image()
  const url = URL.createObjectURL(file)
  try {
    image.src = url
    await image.decode()
    return image
  } finally {
    URL.revokeObjectURL(url)
  }
}

// Draw to a fresh canvas to strip metadata and keep the original photo on this device.
function draw(source: HTMLImageElement, size: number, rotate = false) {
  const canvas = document.createElement("canvas")
  const { naturalWidth: width, naturalHeight: height } = source
  const scale = Math.min(1, size / Math.max(width, height))
  if (!width || !height) throw Error()
  canvas.width = Math.max(1, Math.round((rotate ? height : width) * scale))
  canvas.height = Math.max(1, Math.round((rotate ? width : height) * scale))
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!
  ctx.fillStyle = "white"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  if (rotate) {
    ctx.translate(canvas.width, 0)
    ctx.rotate(Math.PI / 2)
  }
  ctx.drawImage(source, 0, 0, width * scale, height * scale)
  return ctx
}

export async function thumbnail(file: File) {
  const image = await readFile(file)
  for (const size of [320, 240, 160]) {
    const data = draw(image, size).canvas.toDataURL("image/jpeg", 0.82)
    if (data.startsWith("data:image/jpeg;base64,") && data.length <= 60000) return data
  }
  throw Error()
}

function decode(ctx: CanvasRenderingContext2D, photo = false) {
  const { width, height } = ctx.canvas
  const pixels = ctx.getImageData(0, 0, width, height).data
  const luminance = new RGBLuminanceSource(new Int32Array(pixels.buffer), width, height)
  const bitmap = new BinaryBitmap(new HybridBinarizer(luminance))
  const hints = photo ? new Map([[DecodeHintType.TRY_HARDER, true]]) : undefined
  try {
    return new EAN13Reader().decode(bitmap, hints).getText()
  } catch {
    return ""
  }
}

// Keep one small canvas per camera session and read the strip around the guide line.
function readFrame(video: HTMLVideoElement, ctx: CanvasRenderingContext2D) {
  const { videoWidth: width, videoHeight: height } = video
  if (!width || !height) return ""
  const band = Math.min(height, Math.round(width * 0.25))
  const w = Math.min(width, 1280)
  const h = Math.round((band * w) / width)
  if (ctx.canvas.width !== w) ctx.canvas.width = w
  if (ctx.canvas.height !== h) ctx.canvas.height = h
  ctx.drawImage(video, 0, (height - band) / 2, width, band, 0, 0, w, h)
  return decode(ctx)
}

export function PhotoButton({
  label,
  onPick,
  disabled,
  required,
  className,
}: {
  className?: string
  required?: boolean
  label: string
  onPick: (file: File) => void
  disabled?: boolean
}) {
  const ref = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        type="file"
        required={required}
        hidden
        aria-label={label}
        accept="image/*"
        ref={ref}
        onChange={(e) => {
          const file = e.currentTarget.files?.[0]
          e.currentTarget.value = ""
          if (file) onPick(file)
        }}
      />
      <Button
        variant="outline"
        className={className}
        title={label}
        disabled={disabled}
        onClick={() => ref.current?.click()}
      >
        <ImagePlus />
        <span>
          {label}
          {required && (
            <span aria-hidden="true" className="zrd-required">
              {" "}
              *
            </span>
          )}
        </span>
      </Button>
    </>
  )
}

type Mode = "opening" | "live" | "reading" | "paused"

function canStream() {
  return window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === "function"
}

function cameraError(error: unknown) {
  switch ((error as DOMException)?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "相机权限未开启。请在浏览器的网站设置中允许使用相机，或选择条码照片。"
    case "NotFoundError":
      return "未找到摄像头，请选择条码照片。"
    case "NotReadableError":
      return "相机可能被其他应用占用，请关闭后重试。"
    default:
      return "相机启动失败，请重试或选择条码照片。"
  }
}

export function Scanner({
  onScan,
  disabled,
}: {
  onScan: (isbn: string) => void
  disabled?: boolean
}) {
  const { active } = useContext(SurfaceContext)!
  const [mode, setMode] = useState<Mode | null>(null)
  const [message, setMessage] = useState("")
  const anchor = useRef<HTMLButtonElement>(null)
  const capture = useRef<HTMLInputElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const generation = useRef(0)
  const scan = useRef(onScan)
  scan.current = onScan
  const touch = navigator.maxTouchPoints > 0 || window.matchMedia("(pointer: coarse)").matches

  const release = useCallback(() => {
    // A permission prompt or a photo decode can outlive the dialog that requested it.
    generation.current++
    stream.current?.getTracks().forEach((track) => track.stop())
    stream.current = null
  }, [])
  const close = useCallback(() => {
    release()
    setMode(null)
  }, [release])
  const pause = useCallback(
    (reason: string) => {
      release()
      setMessage(reason)
      setMode("paused")
    },
    [release],
  )

  useEffect(() => release, [release])
  useEffect(() => {
    if (!active || disabled) close()
  }, [active, disabled, close])

  async function open() {
    if (!canStream()) {
      pause(
        touch
          ? "拍下封底的 ISBN 条码，确认后将自动识别。"
          : "请在 HTTPS 页面实时扫码，或选择条码照片。",
      )
      // The native capture input must already be mounted when iPad Safari receives the tap.
      if (touch) capture.current?.click()
      return
    }
    release()
    setMessage("")
    setMode("opening")
    const id = generation.current
    try {
      // Request the rear camera in the button's activation handler, before any await.
      const camera = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1440 } },
        audio: false,
      })
      if (id !== generation.current) {
        camera.getTracks().forEach((track) => track.stop())
        return
      }
      stream.current = camera
      setMode("live")
    } catch (error) {
      if (id === generation.current) pause(cameraError(error))
    }
  }

  const usingCamera = mode === "opening" || mode === "live"
  useEffect(() => {
    if (!usingCamera) return
    const stop = () => pause("扫码已暂停。")
    const visibility = () => {
      if (document.hidden) stop()
    }
    document.addEventListener("visibilitychange", visibility)
    window.addEventListener("pagehide", stop)
    return () => {
      document.removeEventListener("visibilitychange", visibility)
      window.removeEventListener("pagehide", stop)
    }
  }, [usingCamera, pause])

  useEffect(() => {
    const camera = stream.current
    const target = video.current
    if (mode !== "live" || !camera || !target) return
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
    if (!ctx) {
      pause("无法读取取景画面，请重新扫码。")
      return
    }
    const id = generation.current
    let timer = 0
    const frame = () => {
      if (id !== generation.current) return
      if (target.readyState >= 2) {
        let code = ""
        try {
          code = readFrame(target, ctx)
        } catch {
          // Wait for the next complete frame during camera startup or rotation.
        }
        if (code) {
          const isbn = isbn13(code)
          if (isbn) {
            close()
            scan.current(isbn)
            return
          }
          setMessage("请对准以 978 或 979 开头的图书条码。")
        }
      }
      timer = window.setTimeout(frame, 210)
    }
    const ended = () => pause("相机连接已中断，请重新扫码。")
    const track = camera.getVideoTracks()[0]
    track?.addEventListener("ended", ended)
    target.muted = true
    target.playsInline = true
    target.srcObject = camera
    void target.play().then(frame, (error) => {
      if (id === generation.current) pause(cameraError(error))
    })
    return () => {
      window.clearTimeout(timer)
      track?.removeEventListener("ended", ended)
      target.srcObject = null
    }
  }, [mode, close, pause])

  async function fromPhoto(file: File) {
    release()
    const id = generation.current
    setMode("reading")
    setMessage("")
    try {
      const image = await readFile(file)
      if (id !== generation.current) return
      const read = (rotate: boolean) => isbn13(decode(draw(image, 1700, rotate), true))
      const isbn = read(false) || read(true)
      if (!isbn) throw Error()
      close()
      scan.current(isbn)
    } catch {
      if (id === generation.current) pause("未识别到 ISBN，请让完整条码清晰入镜后重试。")
    }
  }

  return (
    <>
      <Button
        variant="ghost"
        aria-haspopup="dialog"
        aria-expanded={mode !== null}
        title="扫码或识别条码照片"
        aria-label="扫码或识别条码照片"
        size="icon"
        ref={anchor}
        disabled={disabled}
        onClick={open}
      >
        <ScanBarcode />
      </Button>
      <input
        hidden
        type="file"
        accept="image/*"
        capture="environment"
        aria-label="拍摄 ISBN 条码"
        ref={capture}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ""
          if (file && mode) void fromPhoto(file)
        }}
      />
      {mode && (
        <Overlay
          title="扫描 ISBN 条码"
          className="zrd-scan-dialog"
          onClose={close}
          returnFocus={anchor.current}
        >
          {usingCamera ? (
            <div className="zrd-camera">
              <video ref={video} muted playsInline autoPlay aria-label="条码取景画面" />
              <div className="zrd-scan-frame" aria-hidden="true" />
            </div>
          ) : (
            <div className="zrd-scan-placeholder" aria-hidden="true">
              <ScanBarcode />
            </div>
          )}
          <p role="status" className="zrd-scan-hint">
            {message ||
              (mode === "opening"
                ? "正在打开相机…"
                : mode === "reading"
                  ? "正在识别条码…"
                  : "将封底的 ISBN 条码横向对准取景框")}
          </p>
          <div className="zrd-scan-actions">
            <PhotoButton label="识别条码照片" disabled={mode === "reading"} onPick={fromPhoto} />
            {mode === "paused" && (canStream() || touch) && (
              <Button onClick={open}>
                <Camera />
                {canStream() ? "重新扫码" : "拍摄条码"}
              </Button>
            )}
          </div>
        </Overlay>
      )}
    </>
  )
}
