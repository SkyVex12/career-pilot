// ScreenCaptureKit bridge: one user-selected display/window, excluding our own app.
#import <AppKit/AppKit.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <ImageIO/ImageIO.h>
#include <unistd.h>
#include <math.h>
typedef void (*FrameFn)(uint64_t, const unsigned char *, size_t, uint32_t, uint32_t, uint32_t, uint32_t);
static uint32_t screen_microseconds(CMTime end, CMTime start) {
    double value = CMTimeGetSeconds(CMTimeSubtract(end, start)) * 1000000.0;
    return isfinite(value) ? (uint32_t)fmin(UINT32_MAX, fmax(value, 0)) : 0;
}
typedef void (*ErrorFn)(uint64_t, const char *);
@interface CopilotScreen : NSObject <SCStreamOutput, SCStreamDelegate>
@property (strong) SCStream *stream;
@property (strong) dispatch_queue_t queue;
@property (strong) CIContext *context;
@property uint64_t token;
@property BOOL recording;
@property FrameFn frame;
@property ErrorFn error;
@property CGFloat sourceWidth;
@property CGFloat sourceHeight;
@property (strong) SCStreamConfiguration *configuration;
@end
@implementation CopilotScreen
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    self.error(self.token, error.localizedDescription.UTF8String);
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
    CMTime received = CMClockGetTime(CMClockGetHostTimeClock());
    CMTime sampled = received;
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    if (attachments && CFArrayGetCount(attachments) > 0) {
        NSDictionary *info = (__bridge NSDictionary *)CFArrayGetValueAtIndex(attachments, 0);
        NSNumber *status = info[SCStreamFrameInfoStatus];
        if (status && status.integerValue != SCFrameStatusComplete) return;
        NSNumber *displayTime = info[SCStreamFrameInfoDisplayTime];
        if (displayTime.unsignedLongLongValue) {
            sampled = CMClockMakeHostTimeFromSystemUnits(displayTime.unsignedLongLongValue);
        }
    }
    CVImageBufferRef buffer = CMSampleBufferGetImageBuffer(sample);
    if (!buffer) return;
    @autoreleasepool {
        CIImage *image = [CIImage imageWithCVPixelBuffer:buffer];
        CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        NSData *jpeg = [self.context JPEGRepresentationOfImage:image colorSpace:color options:@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @0.95}];
        if (!self.recording && jpeg.length > 8000000) {
            jpeg = [self.context JPEGRepresentationOfImage:image colorSpace:color options:@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @0.75}];
        }
        CGColorSpaceRelease(color);
        CMTime end = CMClockGetTime(CMClockGetHostTimeClock());
        if (jpeg) self.frame(self.token, jpeg.bytes, jpeg.length, (uint32_t)CVPixelBufferGetWidth(buffer),
            (uint32_t)CVPixelBufferGetHeight(buffer), screen_microseconds(end, received),
            screen_microseconds(end, sampled));
    }
}
@end
// Called inside Tauri's with_webview callback while this NSWindow is on AppKit's main thread.
uint32_t copilot_window_display_id(void *handle) {
    if (![NSThread isMainThread] || !handle) return kCGNullDirectDisplay;
    NSWindow *window = (__bridge NSWindow *)handle;
    NSNumber *number = window.screen.deviceDescription[@"NSScreenNumber"];
    return number.unsignedIntValue;
}

static CGSize copilot_display_pixels(SCDisplay *display) {
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display.displayID);
    if (!mode) return CGSizeMake(CGDisplayPixelsWide(display.displayID), CGDisplayPixelsHigh(display.displayID));
    CGFloat width = CGDisplayModeGetPixelWidth(mode), height = CGDisplayModeGetPixelHeight(mode);
    CGDisplayModeRelease(mode);
    // Normalize a physically rotated monitor to ScreenCaptureKit's coordinate space.
    if ((width > height) != (display.frame.size.width > display.frame.size.height)) return CGSizeMake(height, width);
    return CGSizeMake(width, height);
}

// Resolve the exact display or window in ScreenCaptureKit's permission-filtered source list.
static SCContentFilter *copilot_source_filter(SCShareableContent *content, uint32_t identifier, bool window, CGSize *size) {
    if (window) {
        for (SCWindow *item in content.windows) {
            if (item.windowID == identifier && item.owningApplication && item.owningApplication.processID != getpid()) {
                SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:item];
                CGFloat scale = 1.0;
                CGSize points = item.frame.size;
                if (@available(macOS 14.0, *)) {
                    scale = filter.pointPixelScale;
                    points = filter.contentRect.size;
                } else {
                    // Ventura reports window frames in points. Select the display covering most of the window.
                    CGFloat largestArea = 0;
                    for (SCDisplay *display in content.displays) {
                        CGRect overlap = CGRectIntersection(item.frame, display.frame);
                        if (CGRectIsNull(overlap) || display.frame.size.width <= 0) continue;
                        CGFloat area = overlap.size.width * overlap.size.height;
                        if (area > largestArea) {
                            largestArea = area;
                            scale = copilot_display_pixels(display).width / display.frame.size.width;
                        }
                    }
                }
                *size = CGSizeMake(points.width * scale, points.height * scale);
                return filter;
            }
        }
    } else {
        for (SCDisplay *display in content.displays) {
            if (display.displayID == identifier) {
                NSMutableArray<SCRunningApplication *> *excluded = [NSMutableArray array];
                for (SCRunningApplication *app in content.applications) {
                    if (app.processID == getpid()) [excluded addObject:app];
                }
                if (!excluded.count) return nil;
                SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingApplications:excluded exceptingWindows:@[]];
                if (@available(macOS 14.0, *)) {
                    *size = CGSizeMake(filter.contentRect.size.width * filter.pointPixelScale, filter.contentRect.size.height * filter.pointPixelScale);
                } else {
                    *size = copilot_display_pixels(display);
                }
                return filter;
            }
        }
    }
    return nil;
}

// Called on a Rust worker, never the main thread: ScreenCaptureKit completions must run.
void *copilot_screen_start(uint32_t identifier, bool window, bool recording, uint64_t token, FrameFn frame, ErrorFn error) {
    @autoreleasepool {
        __block SCShareableContent *content = nil;
        __block NSError *failure = nil;
        dispatch_semaphore_t ready = dispatch_semaphore_create(0);
        [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *value, NSError *err) {
            content = value; failure = err; dispatch_semaphore_signal(ready);
        }];
        dispatch_semaphore_wait(ready, DISPATCH_TIME_FOREVER);
        if (!content) { error(token, (failure.localizedDescription ?: @"Screen Recording permission is required.").UTF8String); return NULL; }
        CGSize size = CGSizeZero;
        SCContentFilter *filter = copilot_source_filter(content, identifier, window, &size);
        CGFloat width = size.width, height = size.height;
        if (!filter || width <= 0 || height <= 0) { error(token, "The selected screen or window is no longer available."); return NULL; }
        CGFloat maxWidth = recording ? (width >= height ? 3840.0 : 2160.0) : 1920.0;
        CGFloat maxHeight = recording ? (width >= height ? 2160.0 : 3840.0) : 1080.0;
        CGFloat scale = MIN(1.0, MIN(maxWidth / width, maxHeight / height));
        SCStreamConfiguration *config = [SCStreamConfiguration new];
        config.width = MAX(2, ((NSUInteger)(width * scale) / 2) * 2);
        config.height = MAX(2, ((NSUInteger)(height * scale) / 2) * 2);
        config.minimumFrameInterval = CMTimeMake(1, recording ? 24 : 30);
        config.queueDepth = 3;
        config.showsCursor = YES;
        config.capturesAudio = NO;
        config.pixelFormat = kCVPixelFormatType_32BGRA;
        CopilotScreen *owner = [CopilotScreen new];
        owner.recording = recording; owner.token = token; owner.frame = frame; owner.error = error;
        owner.sourceWidth = width; owner.sourceHeight = height; owner.configuration = config;
        owner.context = [CIContext contextWithOptions:@{kCIContextUseSoftwareRenderer: @NO}];
        owner.queue = dispatch_queue_create("com.copilot.screen.frames", DISPATCH_QUEUE_SERIAL);
        owner.stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:owner];
        if (![owner.stream addStreamOutput:owner type:SCStreamOutputTypeScreen sampleHandlerQueue:owner.queue error:&failure]) {
            error(token, failure.localizedDescription.UTF8String); return NULL;
        }
        [owner.stream startCaptureWithCompletionHandler:^(NSError *err) { failure = err; dispatch_semaphore_signal(ready); }];
        dispatch_semaphore_wait(ready, DISPATCH_TIME_FOREVER);
        if (failure) { error(token, failure.localizedDescription.UTF8String); return NULL; }
        return (__bridge_retained void *)owner;
    }
}
// Called on a Rust worker with its capture lease held. Changing quality keeps the selected source.
bool copilot_screen_quality(void *handle, uint32_t height, uint32_t fps) {
    @autoreleasepool {
        CopilotScreen *owner = (__bridge CopilotScreen *)handle;
        CGFloat scale = MIN(1.0, MIN((height * 16.0 / 9.0) / owner.sourceWidth, height / owner.sourceHeight));
        SCStreamConfiguration *config = owner.configuration;
        NSUInteger oldWidth = config.width, oldHeight = config.height;
        CMTime oldInterval = config.minimumFrameInterval;
        if (fps) config.minimumFrameInterval = CMTimeMake(1, fps);
        config.width = MAX(2, ((NSUInteger)(owner.sourceWidth * scale) / 2) * 2);
        config.height = MAX(2, ((NSUInteger)(owner.sourceHeight * scale) / 2) * 2);
        dispatch_semaphore_t ready = dispatch_semaphore_create(0);
        __block BOOL success = NO;
        [owner.stream updateConfiguration:config completionHandler:^(NSError *err) {
            success = err == nil; dispatch_semaphore_signal(ready);
        }];
        dispatch_semaphore_wait(ready, DISPATCH_TIME_FOREVER);
        if (!success) {
            config.width = oldWidth; config.height = oldHeight; config.minimumFrameInterval = oldInterval;
        }
        return success;
    }
}
void copilot_screen_stop(void *handle) {
    @autoreleasepool {
        CopilotScreen *owner = (__bridge_transfer CopilotScreen *)handle;
        dispatch_semaphore_t stopped = dispatch_semaphore_create(0);
        [owner.stream stopCaptureWithCompletionHandler:^(NSError *error) { dispatch_semaphore_signal(stopped); }];
        dispatch_semaphore_wait(stopped, DISPATCH_TIME_FOREVER);
        [owner.stream removeStreamOutput:owner type:SCStreamOutputTypeScreen error:nil];
        dispatch_sync(owner.queue, ^{});
        owner.stream = nil;
    }
}

static NSData *copilot_encode_snapshot(CGImageRef image, BOOL preview) {
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:image];
    if (preview) {
        return [bitmap representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor: @0.72}];
    }
    return [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

// Ventura has SCStream but not SCScreenshotManager. Collect exactly one complete frame
// from the selected source filter. No display fallback and no Rust callbacks outlive
// the synchronous snapshot request, including timeout/error paths.
@interface CopilotSnapshot : NSObject <SCStreamOutput, SCStreamDelegate>
@property (strong) dispatch_semaphore_t ready;
@property (strong) NSData *data;
@property BOOL preview;
@property (strong) NSString *failure;
@property BOOL finished;
@property BOOL started;
@property BOOL stopping;
- (void)finish:(NSData *)data error:(NSString *)error;
@end
@implementation CopilotSnapshot
- (void)finish:(NSData *)data error:(NSString *)error {
    @synchronized (self) {
        if (self.finished) return;
        self.finished = YES;
        self.data = data;
        self.failure = error;
        dispatch_semaphore_signal(self.ready);
    }
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    [self finish:nil error:error.localizedDescription];
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
    @synchronized (self) { if (self.finished) return; }
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    if (!attachments || CFArrayGetCount(attachments) == 0) return;
    NSDictionary *info = (__bridge NSDictionary *)CFArrayGetValueAtIndex(attachments, 0);
    NSNumber *status = info[SCStreamFrameInfoStatus];
    if (!status || status.integerValue != SCFrameStatusComplete) return;
    CVImageBufferRef buffer = CMSampleBufferGetImageBuffer(sample);
    if (!buffer) return;
    @autoreleasepool {
        CIImage *image = [CIImage imageWithCVPixelBuffer:buffer];
        CIContext *context = [CIContext contextWithOptions:nil];
        CGImageRef cgImage = [context createCGImage:image fromRect:image.extent];
        if (!cgImage) { [self finish:nil error:@"Could not read the screenshot."]; return; }
        NSData *data = copilot_encode_snapshot(cgImage, self.preview);
        CGImageRelease(cgImage);
        [self finish:data error:data ? nil : @"Could not encode the screenshot."];
    }
}
@end

static void copilot_snapshot_stop(SCStream *stream, CopilotSnapshot *owner) {
    @synchronized (owner) {
        // A timeout may precede the start completion. That completion retries cleanup.
        if (!owner.started || owner.stopping) return;
        owner.stopping = YES;
    }
    [stream stopCaptureWithCompletionHandler:^(NSError *err) {
        [stream removeStreamOutput:owner type:SCStreamOutputTypeScreen error:nil];
    }];
}

static NSData *copilot_snapshot_stream(SCContentFilter *filter, SCStreamConfiguration *config, BOOL preview, NSString **failure) {
    CopilotSnapshot *owner = [CopilotSnapshot new];
    owner.preview = preview;
    owner.ready = dispatch_semaphore_create(0);
    dispatch_queue_t queue = dispatch_queue_create("com.copilot.screen.snapshot", DISPATCH_QUEUE_SERIAL);
    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:owner];
    NSError *error = nil;
    if (![stream addStreamOutput:owner type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:&error]) {
        *failure = error.localizedDescription ?: @"Could not start the screenshot.";
        return nil;
    }
    [stream startCaptureWithCompletionHandler:^(NSError *err) {
        if (err) {
            [owner finish:nil error:err.localizedDescription];
            [stream removeStreamOutput:owner type:SCStreamOutputTypeScreen error:nil];
        } else {
            @synchronized (owner) { owner.started = YES; }
            if (owner.finished) copilot_snapshot_stop(stream, owner);
        }
    }];
    if (dispatch_semaphore_wait(owner.ready, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)) != 0)
        [owner finish:nil error:@"The selected source did not provide a screenshot. Try again."];
    // Keep the output owner alive until native capture stops, even when a timeout returns.
    copilot_snapshot_stop(stream, owner);
    *failure = owner.failure;
    return owner.data;
}

// A one-shot request owns its own filter and capture, independently of a running share or recording.
typedef void (*SnapshotFn)(void *, const unsigned char *, size_t, const char *);
void copilot_source_snapshot(uint32_t identifier, bool window, bool preview, void *context, SnapshotFn callback) {
    @autoreleasepool {
        dispatch_semaphore_t ready = dispatch_semaphore_create(0);
        __block SCShareableContent *content = nil;
        __block NSError *failure = nil;
        [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *value, NSError *err) {
            content = value; failure = err; dispatch_semaphore_signal(ready);
        }];
        // Completion blocks own only Objective-C state, never the Rust stack context.
        if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC)) != 0) {
            callback(context, NULL, 0, "Screen access is still pending. Allow Screen Recording, then try again.");
            return;
        }
        CGSize size = CGSizeZero;
        SCContentFilter *filter = copilot_source_filter(content, identifier, window, &size);
        if (!filter || size.width <= 0 || size.height <= 0) {
            callback(context, NULL, 0, (failure.localizedDescription ?: @"The selected display or window is no longer available.").UTF8String);
            return;
        }
        SCStreamConfiguration *config = [SCStreamConfiguration new];
        CGFloat maxWidth = preview ? 320.0 : 1568.0, maxHeight = preview ? 180.0 : 1568.0;
        CGFloat scale = MIN(1.0, MIN(maxWidth / size.width, maxHeight / size.height));
        config.width = MAX(1, (NSUInteger)(size.width * scale));
        config.height = MAX(1, (NSUInteger)(size.height * scale));
        config.showsCursor = NO;
        NSData *data = nil;
        NSString *error = nil;
        if (@available(macOS 14.0, *)) {
            CopilotSnapshot *result = [CopilotSnapshot new];
            result.ready = dispatch_semaphore_create(0);
            [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef image, NSError *err) {
                if (!image) [result finish:nil error:err.localizedDescription ?: @"Screen capture failed."];
                else {
                    NSData *encoded = copilot_encode_snapshot(image, preview);
                    [result finish:encoded error:encoded ? nil : @"Could not encode the screenshot."];
                }
            }];
            if (dispatch_semaphore_wait(result.ready, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)) != 0)
                [result finish:nil error:@"The selected source did not provide a screenshot. Try again."];
            data = result.data;
            error = result.failure;
        } else {
            data = copilot_snapshot_stream(filter, config, preview, &error);
        }
        // Exactly one callback on the calling worker, before its Rust context is released.
        if (data) callback(context, data.bytes, data.length, NULL);
        else callback(context, NULL, 0, (error ?: @"Screen capture failed.").UTF8String);
    }
}
