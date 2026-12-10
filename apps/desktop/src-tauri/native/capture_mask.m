// Experimental capture exclusion for our own windows. No capture-app hooks or private API.
// AVFoundation documents preventsCapture for video, not masks over arbitrary WebKit UI.
// Actual receiver-side meeting tests are required before claiming compatibility.
#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#include <stdint.h>
#include <string.h>

static char CopilotCaptureMaskKey;
static char PrivateViewerKey;
static BOOL private_viewer_sharing_matches(NSWindow *viewer, NSWindowSharingType requested);

@interface CopilotCaptureMask : NSObject
@property (weak) NSWindow *window;
@property (weak) NSView *view;
@property (strong) CALayer *previousMask;
@property (strong) AVSampleBufferDisplayLayer *shield;
@property (strong) NSColor *background;
@property BOOL opaque;
@property BOOL shadow;
@property BOOL active;
@property (strong) NSTimer *timer;
@property (strong) id wakeObserver;
- (BOOL)install:(NSWindow *)window;
- (void)remove;
- (BOOL)prime;
- (AVQueuedSampleBufferRenderingStatus)renderStatus;
- (void)flushRenderer;
- (void)refresh:(NSNotification *)notification;
@end

@implementation CopilotCaptureMask
- (AVQueuedSampleBufferRenderingStatus)renderStatus {
    if (@available(macOS 14.0, *)) return self.shield.sampleBufferRenderer.status;
    return self.shield.status;
}
- (void)flushRenderer {
    if (@available(macOS 14.0, *)) [self.shield.sampleBufferRenderer flush];
    else [self.shield flush];
}
- (BOOL)prime {
    // One opaque image supplies mask alpha. A layer background color alone is not video
    // content and does not exercise preventsCapture. All CF objects have bounded ownership.
    CVPixelBufferRef pixels = NULL;
    NSDictionary *attributes = @{(__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{}};
    if (CVPixelBufferCreate(kCFAllocatorDefault, 2, 2, kCVPixelFormatType_32BGRA,
                           (__bridge CFDictionaryRef)attributes, &pixels) != kCVReturnSuccess)
        return NO;
    CVReturn lock = CVPixelBufferLockBaseAddress(pixels, 0);
    if (lock != kCVReturnSuccess) { CFRelease(pixels); return NO; }
    void *base = CVPixelBufferGetBaseAddress(pixels);
    if (base) memset(base, 255, CVPixelBufferGetDataSize(pixels));
    CVPixelBufferUnlockBaseAddress(pixels, 0);
    if (!base) { CFRelease(pixels); return NO; }

    CMVideoFormatDescriptionRef format = NULL;
    CMSampleBufferRef sample = NULL;
    OSStatus result = CMVideoFormatDescriptionCreateForImageBuffer(kCFAllocatorDefault, pixels, &format);
    if (result == noErr) {
        CMSampleTimingInfo timing = {kCMTimeInvalid, kCMTimeZero, kCMTimeInvalid};
        result = CMSampleBufferCreateReadyWithImageBuffer(kCFAllocatorDefault, pixels,
                                                         format, &timing, &sample);
    }
    if (result == noErr && sample) {
        CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, true);
        if (attachments && CFArrayGetCount(attachments)) {
            CFMutableDictionaryRef entry = (CFMutableDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
            CFDictionarySetValue(entry, kCMSampleAttachmentKey_DisplayImmediately, kCFBooleanTrue);
        }
        if (@available(macOS 14.0, *)) [self.shield.sampleBufferRenderer enqueueSampleBuffer:sample];
        else [self.shield enqueueSampleBuffer:sample];
    }
    if (sample) CFRelease(sample);
    if (format) CFRelease(format);
    CFRelease(pixels);
    return result == noErr && [self renderStatus] != AVQueuedSampleBufferRenderingStatusFailed;
}

- (BOOL)install:(NSWindow *)window {
    // Include the native title bar in the mask, not just the WKWebView. Otherwise an
    // apparently empty window frame could still be visible in the meeting stream.
    NSView *view = window.contentView.superview ?: window.contentView;
    if (!view) return NO;
    self.window = window;
    self.view = view;
    view.wantsLayer = YES;
    if (!view.layer) return NO;
    self.previousMask = view.layer.mask;
    self.background = window.backgroundColor;
    self.opaque = window.opaque;
    self.shadow = window.hasShadow;
    self.shield = [AVSampleBufferDisplayLayer layer];
    self.shield.videoGravity = AVLayerVideoGravityResize;
    self.shield.preventsCapture = YES;
    if (![self prime]) return NO;

    self.active = YES;
    window.opaque = NO;
    window.backgroundColor = NSColor.clearColor;
    window.hasShadow = NO;
    [self refresh:nil];
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    for (NSNotificationName name in @[NSWindowDidResizeNotification,
                                      NSWindowDidChangeBackingPropertiesNotification,
                                      NSWindowDidDeminiaturizeNotification,
                                      NSWindowDidBecomeKeyNotification]) {
        [center addObserver:self selector:@selector(refresh:) name:name object:window];
    }
    [center addObserver:self selector:@selector(closing:) name:NSWindowWillCloseNotification object:window];
    __weak CopilotCaptureMask *weakSelf = self;
    self.wakeObserver = [NSWorkspace.sharedWorkspace.notificationCenter
        addObserverForName:NSWorkspaceDidWakeNotification object:nil queue:NSOperationQueue.mainQueue
        usingBlock:^(NSNotification *note) { [weakSelf refresh:note]; }];
    // Keep the single video frame alive/recoverable across renderer resets. A weak timer
    // callback avoids retaining a closed window's controller indefinitely.
    self.timer = [NSTimer timerWithTimeInterval:1 repeats:YES block:^(NSTimer *timer) {
        [weakSelf refresh:nil];
    }];
    [NSRunLoop.mainRunLoop addTimer:self.timer forMode:NSRunLoopCommonModes];
    return YES;
}

- (void)refresh:(NSNotification *)notification {
    if (!self.active) return;
    NSWindow *window = self.window;
    NSView *view = self.view;
    if (!window || !view) { [self remove]; return; }
    BOOL needsFlush;
    NSError *renderError;
    if (@available(macOS 14.0, *)) {
        needsFlush = self.shield.sampleBufferRenderer.requiresFlushToResumeDecoding;
        renderError = self.shield.sampleBufferRenderer.error;
    } else {
        needsFlush = self.shield.requiresFlushToResumeDecoding;
        renderError = self.shield.error;
    }
    BOOL wake = [notification.name isEqualToString:NSWorkspaceDidWakeNotification];
    if (wake || needsFlush || [self renderStatus] == AVQueuedSampleBufferRenderingStatusFailed) {
        [self flushRenderer];
        if (![self prime]) {
            // Recover usability, not a false guarantee of capture protection.
            NSLog(@"Copilot: experimental capture mask failed (%@); restoring visible content. Stop screen sharing and retry Stealth mode.", renderError);
            [self remove];
            if (objc_getAssociatedObject(window, &PrivateViewerKey) &&
                !private_viewer_sharing_matches(window, NSWindowSharingNone))
                [window orderOut:nil];
            return;
        }
    }
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.shield.frame = view.layer.bounds;
    self.shield.contentsScale = window.backingScaleFactor;
    view.layer.mask = self.shield;
    [CATransaction commit];
}

- (void)closing:(NSNotification *)notification { [self remove]; }

- (void)remove {
    [self.timer invalidate];
    self.timer = nil;
    [NSNotificationCenter.defaultCenter removeObserver:self];
    if (self.wakeObserver) {
        [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self.wakeObserver];
        self.wakeObserver = nil;
    }
    if (!self.active) return;
    self.active = NO;
    if (self.view.layer.mask == self.shield) self.view.layer.mask = self.previousMask;
    self.window.backgroundColor = self.background;
    self.window.opaque = self.opaque;
    self.window.hasShadow = self.shadow;
    [self flushRenderer];
}

- (void)dealloc {
    [self.timer invalidate];
    [NSNotificationCenter.defaultCenter removeObserver:self];
    if (self.wakeObserver)
        [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self.wakeObserver];
}
@end

// Called only inside Tauri's with_webview callback, on AppKit's main thread.
int32_t copilot_capture_mask_set(void *handle, uint8_t enabled) {
    if (![NSThread isMainThread] || !handle) return -1;
    NSWindow *window = (__bridge NSWindow *)handle;
    CopilotCaptureMask *mask = objc_getAssociatedObject(window, &CopilotCaptureMaskKey);
    if (!enabled) {
        [mask remove];
        objc_setAssociatedObject(window, &CopilotCaptureMaskKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        return 0;
    }
    if (mask.active) { [mask refresh:nil]; return mask.active ? 0 : -2; }
    mask = [CopilotCaptureMask new];
    if (![mask install:window]) return -2;
    objc_setAssociatedObject(window, &CopilotCaptureMaskKey, mask, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    return 0;
}

// A minimized window's default Dock tile reproduces the window contents. Give
// this window its own static icon before it can show or receive private video.
static void set_private_viewer_dock_tile(NSWindow *viewer) {
    NSDockTile *tile = viewer.dockTile;
    NSImage *icon = NSApp.applicationIconImage ?: [NSImage imageNamed:NSImageNameApplicationIcon];
    if ([tile.contentView isKindOfClass:NSImageView.class] && ((NSImageView *)tile.contentView).image == icon)
        return;
    NSImageView *image = [[NSImageView alloc] initWithFrame:NSMakeRect(0, 0, tile.size.width, tile.size.height)];
    image.image = icon;
    image.imageScaling = NSImageScaleProportionallyUpOrDown;
    image.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    tile.contentView = image;
    [tile display];
}

// A restricted window can disappear from this list. A missing record or one
// without a sharing field is unknown, never a positive read-only confirmation.
static NSNumber *private_viewer_server_sharing(NSWindow *viewer) {
    NSInteger windowNumber = viewer.windowNumber;
    if (windowNumber <= 0) return nil;
    NSArray *info = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow,
                                                                 (CGWindowID)windowNumber));
    NSDictionary *entry = info.firstObject;
    NSNumber *number = entry[(__bridge NSString *)kCGWindowNumber];
    NSNumber *pid = entry[(__bridge NSString *)kCGWindowOwnerPID];
    if (number.integerValue != windowNumber || pid.intValue != NSProcessInfo.processInfo.processIdentifier)
        return nil;
    return entry[(__bridge NSString *)kCGWindowSharingState];
}

static BOOL private_viewer_sharing_matches(NSWindow *viewer, NSWindowSharingType requested) {
    NSNumber *observed = private_viewer_server_sharing(viewer);
    if (observed) return observed.unsignedIntegerValue == (NSUInteger)requested;
    return viewer.sharingType == requested;
}

static int32_t private_viewer_visibility_status(NSWindow *viewer, BOOL stealth, BOOL mask) {
    NSWindowSharingType sharing = stealth ? NSWindowSharingNone : NSWindowSharingReadOnly;
    if (private_viewer_sharing_matches(viewer, sharing)) return 0;
    [CATransaction flush];
    if (private_viewer_sharing_matches(viewer, sharing)) return 0;
    if (stealth && !mask) {
        [viewer orderOut:nil];
        return -2;
    }
    // 1: release unconfirmed. 2: AV mask installed but legacy flag unconfirmed.
    return stealth ? 2 : 1;
}

// A null opener rechecks protection for a token request or settings change. Only
// the explicit Open action may change Spaces, raise the viewer or take focus.
int32_t copilot_private_viewer_prepare(void *handle, void *openerHandle, uint8_t stealth, uint8_t useExperimentalMask) {
    if (![NSThread isMainThread] || !handle || handle == openerHandle) return -1;
    NSWindow *viewer = (__bridge NSWindow *)handle;
    objc_setAssociatedObject(viewer, &PrivateViewerKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    set_private_viewer_dock_tile(viewer);
    NSWindowSharingType sharing = stealth ? NSWindowSharingNone : NSWindowSharingReadOnly;
    // After switching None -> ReadOnly, AppKit can continue to return None
    // even when WindowServer reports ReadOnly. Write on every transition,
    // including re-enabling protection after that stale readback.
    viewer.sharingType = sharing;
    // CoRuby's sharing, recording and screenshot paths independently exclude
    // this process using their SCContentFilter.
    BOOL mask = stealth && useExperimentalMask;
    if (copilot_capture_mask_set(handle, mask) != 0) return -3;
    if (mask) {
        CopilotCaptureMask *installed = objc_getAssociatedObject(viewer, &CopilotCaptureMaskKey);
        if (!installed.active || !installed.shield.preventsCapture || installed.view.layer.mask != installed.shield)
            return -3;
    }
    if (!mask) {
        if (!viewer.opaque) viewer.opaque = YES;
        if (![viewer.backgroundColor isEqual:NSColor.windowBackgroundColor])
            viewer.backgroundColor = NSColor.windowBackgroundColor;
    }
    int32_t visibilityStatus = private_viewer_visibility_status(viewer, stealth, mask);
    if (!openerHandle || visibilityStatus < 0) return visibilityStatus;

    NSWindow *opener = (__bridge NSWindow *)openerHandle;
    NSScreen *screen = opener.screen;
    if (!screen || NSIsEmptyRect(screen.visibleFrame)) return -4;
    NSRect visible = screen.visibleFrame;
    BOOL needsPlacement = !viewer.visible || viewer.miniaturized || !viewer.isOnActiveSpace ||
                          viewer.screen != screen || !NSIntersectsRect(viewer.frame, visible);
    NSWindowCollectionBehavior behavior = viewer.collectionBehavior;
    behavior &= ~(NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenPrimary |
                  NSWindowCollectionBehaviorFullScreenNone);
    viewer.collectionBehavior = behavior | NSWindowCollectionBehaviorMoveToActiveSpace |
                                NSWindowCollectionBehaviorFullScreenAuxiliary;
    if (viewer.miniaturized) [viewer deminiaturize:nil];
    if (needsPlacement) {
        NSRect frame = viewer.frame;
        frame.size.width = MIN(NSWidth(frame), NSWidth(visible));
        frame.size.height = MIN(NSHeight(frame), NSHeight(visible));
        frame.origin.x = MAX(NSMinX(visible), MIN(NSMaxX(visible) - NSWidth(frame),
                             NSMidX(opener.frame) - NSWidth(frame) / 2));
        frame.origin.y = MAX(NSMinY(visible), MIN(NSMaxY(visible) - NSHeight(frame),
                             NSMidY(opener.frame) - NSHeight(frame) / 2));
        [viewer setFrame:frame display:NO];
    }
    if (@available(macOS 14.0, *)) [NSApp activate];
    else [NSApp activateIgnoringOtherApps:YES];
    [viewer makeKeyAndOrderFront:nil];
    if (!viewer.visible || !NSIntersectsRect(viewer.frame, visible)) return -5;
    // A hidden window may have been absent from the WindowServer list earlier.
    return private_viewer_visibility_status(viewer, stealth, mask);
}
