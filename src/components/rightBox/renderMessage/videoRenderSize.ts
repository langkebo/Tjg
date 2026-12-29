interface VideoImageSizeInput {
  width?: number | undefined
  height?: number | undefined
  isMobile: boolean
  maxWidth: number
}

/** 计算视频缩略图固定宽高：纵向与横向分别锁定尺寸，避免横向退化为正方形或纵向。 */
export function resolveVideoImageSize(input: VideoImageSizeInput): { width: string; height: string } {
  const { isMobile, maxWidth } = input
  let width = input.width
  let height = input.height

  const VERTICAL_MAX_WIDTH = isMobile ? 170 : 150
  const VERTICAL_MAX_HEIGHT = isMobile ? 300 : 290
  const HORIZONTAL_FIXED_WIDTH = isMobile ? 350 : 320
  const HORIZONTAL_FIXED_HEIGHT = isMobile ? 160 : 170

  if (!width || !height) {
    width = HORIZONTAL_FIXED_WIDTH
    height = HORIZONTAL_FIXED_HEIGHT
  }

  const isVertical = height > width
  const limitedHorizontalWidth = Math.min(HORIZONTAL_FIXED_WIDTH, maxWidth)
  const limitedVerticalWidth = Math.min(VERTICAL_MAX_WIDTH, maxWidth)
  const finalWidth = isVertical ? limitedVerticalWidth : limitedHorizontalWidth
  const finalHeight = isVertical ? VERTICAL_MAX_HEIGHT : HORIZONTAL_FIXED_HEIGHT

  // 向上取整避免小数导致的抖动
  return {
    width: `${Math.ceil(finalWidth)}px`,
    height: `${Math.ceil(finalHeight)}px`
  }
}
