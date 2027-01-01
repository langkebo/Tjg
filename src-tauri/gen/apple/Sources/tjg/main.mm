#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

#include "bindings/bindings.h"
#import "TjgBridge.h"

// ── iOS WKWebView 自动播放补丁 ──────────────────────────────────────
// 提示音（消息/来电铃声）由 JS 在收到事件时播放，没有用户手势；
// WKWebView 默认 mediaTypesRequiringUserActionForPlayback = 全部媒体类型，
// 会直接拒绝 play()。这里在 WKWebView 初始化时把该策略清空（等价于 Android
// MainActivity 设置 mediaPlaybackRequiresUserGesture = false）。
static IMP gTjgOrigInitWithFrameConfig = NULL;

static id TjgInitWithFrameConfiguration(id self, SEL _cmd, CGRect frame, WKWebViewConfiguration *configuration) {
    if (!gTjgOrigInitWithFrameConfig) {
        return nil;
    }
    typedef id (*TjgInitFn)(id, SEL, CGRect, WKWebViewConfiguration *);
    WKWebView *webView = (WKWebView *)((TjgInitFn)gTjgOrigInitWithFrameConfig)(self, _cmd, frame, configuration);
    if (@available(iOS 10.0, *)) {
        webView.configuration.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
        webView.configuration.allowsInlineMediaPlayback = YES;
    }
    NSLog(@"[TjgMedia] WKWebView autoplay enabled");
    return webView;
}

static void tjg_allow_media_autoplay(void) {
    Class webViewClass = NSClassFromString(@"WKWebView");
    if (!webViewClass) {
        return;
    }
    Method method = class_getInstanceMethod(webViewClass, @selector(initWithFrame:configuration:));
    if (!method) {
        return;
    }
    gTjgOrigInitWithFrameConfig = method_setImplementation(method, (IMP)TjgInitWithFrameConfiguration);
}

int main(int argc, char *argv[]) {
    (void)argc;
    (void)argv;

    @autoreleasepool {
        // ── 主 runloop 探针 ─────────────────────────────────────────
        // SplashScreen.mm 的重试、KeyboardAccessory.mm 的通知订阅、
        // BadgeBridge.mm 的 setBadgeCount: 全部跑在主队列上。
        // 探针通过 (Xcode 控制台可见 [TjgProbe] main runloop is serviced)
        // 即证实 tao 的 UIApplicationMain 已驱动主 runloop。
        dispatch_async(dispatch_get_main_queue(), ^{
            NSLog(@"[TjgProbe] main runloop is serviced");
        });
        // ────────────────────────────────────────────────────────────

        // 两个补丁都必须在 UIApplicationMain 之前发起：
        //   内部会 dispatch 到主队列，等 runloop 起来后安装。
        //   tjg_install_apns_hooks 会在 5s 内重试等到 AppDelegate class 就绪。
        tjg_disable_keyboard_accessory();
        tjg_install_apns_hooks();
        tjg_allow_media_autoplay();

        ffi::start_app();
    }

    // 正常情况下 start_app 内部的 UIApplicationMain 不会返回，这里只是兜底。
    return 0;
}
