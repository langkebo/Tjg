use base64::{Engine as _, engine::general_purpose};
use image::ImageFormat;
#[cfg(target_os = "macos")]
use image::ImageReader;
use serde::Serialize;
use std::path::Path;
#[cfg(target_os = "macos")]
use std::process::Command;
use tauri::Result as TauriResult;

#[derive(Debug, Clone, Serialize)]
pub struct VideoThumbnailInfo {
    pub thumbnail_base64: String,
    pub width: u32,
    pub height: u32,
    #[cfg(target_os = "macos")]
    pub duration: f64,
}

/// 生成视频缩略图
pub async fn generate_video_thumbnail(
    video_path: &str,
    target_time: Option<f64>,
) -> TauriResult<VideoThumbnailInfo> {
    let path = Path::new(video_path);

    if !path.exists() {
        return Err(tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "video file not found",
        )));
    }

    // 根据平台选择不同的实现
    #[cfg(target_os = "macos")]
    {
        generate_thumbnail_macos(video_path, target_time).await
    }

    #[cfg(target_os = "windows")]
    {
        generate_thumbnail_windows(video_path, target_time).await
    }

    #[cfg(target_os = "linux")]
    {
        generate_thumbnail_linux(video_path, target_time).await
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Err(tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "video thumbnail generation is not supported on this platform",
        )))
    }
}

#[cfg(target_os = "macos")]
async fn generate_thumbnail_macos(
    video_path: &str,
    _target_time: Option<f64>,
) -> TauriResult<VideoThumbnailInfo> {
    use std::fs;

    // 检查视频文件是否存在
    if !Path::new(video_path).exists() {
        return Err(tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("video file not found: {}", video_path),
        )));
    }

    // 每次生成使用独立的临时输出目录，避免同名视频或并发上传命中旧缩略图
    let temp_dir = std::env::temp_dir();
    let unique_seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let output_dir = temp_dir.join(format!(
        "tjg-video-thumb-{}-{}",
        std::process::id(),
        unique_seed
    ));
    fs::create_dir_all(&output_dir).map_err(|e| {
        tauri::Error::Io(std::io::Error::other(format!(
            "failed to create thumbnail output dir: {}",
            e
        )))
    })?;

    // 使用 qlmanage 生成缩略图
    let output = Command::new("/usr/bin/qlmanage")
        .args([
            "-t",
            "-s",
            "300", // 缩略图大小
            "-o",
            output_dir.to_str().ok_or_else(|| {
                tauri::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "Invalid temp directory path",
                ))
            })?,
            video_path,
        ])
        .output()
        .map_err(|e| {
            tauri::Error::Io(std::io::Error::other(format!(
                "failed to run qlmanage: {}",
                e
            )))
        })?;

    if !output.status.success() {
        let _ = fs::remove_dir_all(&output_dir);
        return Err(tauri::Error::Io(std::io::Error::other(format!(
            "qlmanage failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ))));
    }

    // 寻找生成的缩略图文件
    let video_file_stem = Path::new(video_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("video");

    let mut generated_thumbnail = None;
    if let Ok(entries) = fs::read_dir(&output_dir) {
        for entry in entries {
            if let Ok(entry) = entry
                && let Some(name) = entry.file_name().to_str()
                && name.ends_with(".png")
            {
                generated_thumbnail = Some(entry.path());
                break;
            }
        }
    }

    let thumbnail_path = if let Some(path) = generated_thumbnail {
        path
    } else {
        // 如果没找到，尝试默认路径
        let default_path = output_dir.join(format!("{}.png", video_file_stem));
        if default_path.exists() {
            default_path
        } else {
            let _ = fs::remove_dir_all(&output_dir);
            return Err(tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!(
                    "generated thumbnail not found, video_file_stem: {}",
                    video_file_stem
                ),
            )));
        }
    };

    // 读取生成的缩略图
    let thumbnail_data = tokio::fs::read(&thumbnail_path).await.map_err(|e| {
        tauri::Error::Io(std::io::Error::other(format!(
            "failed to read thumbnail: {}",
            e
        )))
    })?;

    // 获取图像尺寸
    let img = ImageReader::new(std::io::Cursor::new(&thumbnail_data))
        .with_guessed_format()
        .map_err(|e| {
            tauri::Error::Io(std::io::Error::other(format!(
                "failed to read image format: {}",
                e
            )))
        })?
        .decode()
        .map_err(|e| {
            tauri::Error::Io(std::io::Error::other(format!(
                "failed to decode image: {}",
                e
            )))
        })?;

    let width = img.width();
    let height = img.height();

    // 转换为 RGB 格式（去除透明度通道），然后转换为 JPEG
    let rgb_img = img.to_rgb8();
    let mut jpeg_data = Vec::new();

    image::DynamicImage::ImageRgb8(rgb_img)
        .write_to(&mut std::io::Cursor::new(&mut jpeg_data), ImageFormat::Jpeg)
        .map_err(|e| {
            tauri::Error::Io(std::io::Error::other(format!(
                "failed to convert to JPEG: {}",
                e
            )))
        })?;

    // 转换为 base64
    let base64_string = general_purpose::STANDARD.encode(&jpeg_data);

    // 清理临时文件与输出目录
    let _ = tokio::fs::remove_file(&thumbnail_path).await;
    let _ = tokio::fs::remove_dir_all(&output_dir).await;

    // 获取视频时长（优先 avmediainfo，失败回退 mdls）
    let duration = get_video_duration_macos(video_path).await.unwrap_or(0.0);

    Ok(VideoThumbnailInfo {
        thumbnail_base64: base64_string,
        width,
        height,
        #[cfg(target_os = "macos")]
        duration,
    })
}

#[cfg(target_os = "macos")]
fn parse_avmediainfo_duration(output: &str) -> Option<f64> {
    for line in output.lines() {
        let Some(rest) = line.trim().strip_prefix("Duration:") else {
            continue;
        };
        let token = rest.split_whitespace().next()?;
        let duration = token.parse::<f64>().ok()?;
        if duration.is_finite() && duration > 0.0 {
            return Some(duration);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn parse_mdls_duration(output: &str) -> Option<f64> {
    let duration_str = output.split('=').nth(1)?.trim();
    let duration = duration_str.parse::<f64>().ok()?;
    if duration.is_finite() && duration > 0.0 {
        Some(duration)
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
async fn get_video_duration_macos(video_path: &str) -> Option<f64> {
    // avmediainfo 直接读取文件头，不依赖 Spotlight 索引，适用于缓存目录与临时文件
    if let Ok(output) = Command::new("/usr/bin/avmediainfo")
        .arg(video_path)
        .output()
        && output.status.success()
        && let Some(duration) = parse_avmediainfo_duration(&String::from_utf8_lossy(&output.stdout))
    {
        return Some(duration);
    }

    let output = Command::new("/usr/bin/mdls")
        .args(["-name", "kMDItemDurationSeconds", video_path])
        .output()
        .ok()?;

    if output.status.success() {
        parse_mdls_duration(&String::from_utf8_lossy(&output.stdout))
    } else {
        None
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn parses_duration_from_avmediainfo_output() {
        let output = "Duration: 2.000 seconds (2000/1000)\n";
        assert_eq!(parse_avmediainfo_duration(output), Some(2.0));
    }

    #[test]
    fn ignores_invalid_avmediainfo_duration() {
        assert_eq!(parse_avmediainfo_duration("Duration: invalid\n"), None);
        assert_eq!(parse_avmediainfo_duration("no duration here\n"), None);
    }

    #[test]
    fn parses_duration_from_mdls_output() {
        assert_eq!(
            parse_mdls_duration("kMDItemDurationSeconds = 12.5\n"),
            Some(12.5)
        );
        assert_eq!(
            parse_mdls_duration("kMDItemDurationSeconds = (null)\n"),
            None
        );
    }
}

#[cfg(target_os = "windows")]
unsafe fn convert_hbitmap_to_image_data(
    hbitmap: windows::Win32::Graphics::Gdi::HBITMAP,
) -> TauriResult<(u32, u32, Vec<u8>)> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::*;

    unsafe {
        // 获取位图信息
        let mut bitmap = BITMAP::default();
        let result = GetObjectW(
            hbitmap.into(),
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut bitmap as *mut _ as *mut _),
        );

        if result == 0 {
            return Err(tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                "failed to get bitmap info",
            )));
        }

        let width = bitmap.bmWidth as u32;
        let height = bitmap.bmHeight as u32;

        // 创建设备上下文
        let hdc = GetDC(Some(HWND::default()));
        if hdc.is_invalid() {
            return Err(tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                "failed to create device context",
            )));
        }

        let mem_dc = CreateCompatibleDC(Some(hdc));
        if mem_dc.is_invalid() {
            ReleaseDC(Some(HWND::default()), hdc);
            return Err(tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                "failed to create compatible device context",
            )));
        }

        // 选择位图到内存DC
        let old_bitmap = SelectObject(mem_dc, hbitmap.into());

        // 准备位图信息头
        let mut bmp_info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: -(height as i32), // 负值表示自顶向下
                biPlanes: 1,
                biBitCount: 24, // RGB 格式
                biCompression: BI_RGB.0,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [RGBQUAD::default()],
        };

        // 计算图像数据大小
        let stride = ((width * 3 + 3) / 4) * 4; // 4字节对齐
        let data_size = stride * height;
        let mut image_data = vec![0u8; data_size as usize];

        // 获取位图数据
        let result = GetDIBits(
            mem_dc,
            hbitmap,
            0,
            height,
            Some(image_data.as_mut_ptr() as *mut _),
            &mut bmp_info,
            DIB_RGB_COLORS,
        );

        // 清理资源
        SelectObject(mem_dc, old_bitmap);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(Some(HWND::default()), hdc);

        if result == 0 {
            return Err(tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                "failed to get bitmap data",
            )));
        }

        // 转换 BGR 到 RGB 并去除填充
        let mut rgb_data = Vec::with_capacity((width * height * 3) as usize);
        for y in 0..height {
            for x in 0..width {
                let offset = (y * stride + x * 3) as usize;
                if offset + 2 < image_data.len() {
                    // BGR 转 RGB
                    rgb_data.push(image_data[offset + 2]); // R
                    rgb_data.push(image_data[offset + 1]); // G
                    rgb_data.push(image_data[offset]); // B
                }
            }
        }

        Ok((width, height, rgb_data))
    }
}

#[cfg(target_os = "windows")]
async fn generate_thumbnail_windows(
    video_path: &str,
    _target_time: Option<f64>,
) -> TauriResult<VideoThumbnailInfo> {
    use windows::{Win32::Foundation::*, Win32::System::Com::*, Win32::UI::Shell::*, core::*};

    // 检查视频文件是否存在
    if !Path::new(video_path).exists() {
        return Err(tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("video file not found: {}", video_path),
        )));
    }

    // 初始化 COM
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(|e| {
                tauri::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    format!("failed to initialize COM: {:?}", e),
                ))
            })?;
    }

    let result = unsafe {
        // 将文件路径转换为宽字符
        let video_path_wide: Vec<u16> = video_path
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let video_path_pcwstr = PCWSTR(video_path_wide.as_ptr());

        // 创建 ShellItem
        let shell_item: IShellItem =
            SHCreateItemFromParsingName(video_path_pcwstr, None).map_err(|e| {
                tauri::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    format!("failed to create ShellItem: {:?}", e),
                ))
            })?;

        // 获取缩略图
        let image_factory: IShellItemImageFactory = shell_item.cast().map_err(|e| {
            tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                format!("failed to get image factory: {:?}", e),
            ))
        })?;

        // 设置缩略图大小
        let size = SIZE { cx: 300, cy: 300 };

        // 获取缩略图 HBITMAP
        let hbitmap = image_factory
            .GetImage(size, SIIGBF_RESIZETOFIT)
            .map_err(|e| {
                tauri::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    format!(
                        "failed to get thumbnail, possibly unsupported video format: {:?}",
                        e
                    ),
                ))
            })?;

        // 将 HBITMAP 转换为图像数据
        convert_hbitmap_to_image_data(hbitmap)
    };

    // 清理 COM
    unsafe {
        CoUninitialize();
    }

    let (width, height, image_data) = result?;

    // 创建图像并转换为 JPEG
    let img = image::RgbImage::from_raw(width, height, image_data).ok_or_else(|| {
        tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::Other,
            "failed to create image",
        ))
    })?;

    let mut jpeg_data = Vec::new();
    image::DynamicImage::ImageRgb8(img)
        .write_to(&mut std::io::Cursor::new(&mut jpeg_data), ImageFormat::Jpeg)
        .map_err(|e| {
            tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                format!("failed to convert to JPEG: {}", e),
            ))
        })?;

    // 转换为 base64
    let base64_string = general_purpose::STANDARD.encode(&jpeg_data);

    Ok(VideoThumbnailInfo {
        thumbnail_base64: base64_string,
        width,
        height,
    })
}

#[cfg(target_os = "linux")]
async fn generate_thumbnail_linux(
    _video_path: &str,
    _target_time: Option<f64>,
) -> TauriResult<VideoThumbnailInfo> {
    // Linux 实现可以使用 gstreamer 或其他方案
    Err(tauri::Error::Io(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "video thumbnail generation is not supported on Linux",
    )))
}

/// Tauri 命令：生成视频缩略图
#[tauri::command]
pub async fn get_video_thumbnail(
    video_path: String,
    target_time: Option<f64>,
) -> Result<VideoThumbnailInfo, String> {
    generate_video_thumbnail(&video_path, target_time)
        .await
        .map_err(|e| e.to_string())
}
