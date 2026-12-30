/**
 * 二维码高对比度配色：n-qr-code 的 canvas 绘制不接受 CSS 变量，
 * 且扫码识别要求固定的黑白配色，因此以常量集中维护供各处二维码共用。
 */
export const QR_CODE_FOREGROUND = '#000000'
export const QR_CODE_BACKGROUND = '#ffffff'
