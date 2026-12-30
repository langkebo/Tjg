export interface ImageSizeSource {
  width?: number
  height?: number
}

export interface ImageSizeLimits {
  maxWidth: number
  maxHeight: number
  minWidth: number
  minHeight: number
}

/** 按原始尺寸等比缩放到限定范围内，并兜底最小尺寸；无原始尺寸时使用最大尺寸 */
export const resolveImageDisplayStyle = (
  body: ImageSizeSource | undefined,
  limits: ImageSizeLimits
): { width: string; height: string } => {
  let width = body?.width
  let height = body?.height

  if (!width || !height) {
    width = limits.maxWidth
    height = limits.maxHeight
  }

  const aspectRatio = width / height
  let finalWidth = width
  let finalHeight = height

  if (width > limits.maxWidth || height > limits.maxHeight) {
    if (width / height > limits.maxWidth / limits.maxHeight) {
      finalWidth = limits.maxWidth
      finalHeight = limits.maxWidth / aspectRatio
    } else {
      finalHeight = limits.maxHeight
      finalWidth = limits.maxHeight * aspectRatio
    }
  }

  finalWidth = Math.max(finalWidth, limits.minWidth)
  finalHeight = Math.max(finalHeight, limits.minHeight)

  return {
    width: `${Math.ceil(finalWidth)}px`,
    height: `${Math.ceil(finalHeight)}px`
  }
}
