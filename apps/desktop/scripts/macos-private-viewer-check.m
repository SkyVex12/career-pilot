// Exercise the same AppKit entry point as a host opening the private viewer.
#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <QuartzCore/QuartzCore.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern int32_t copilot_private_viewer_prepare(void *viewer, void *opener, uint8_t stealth,
                                             uint8_t use_experimental_mask);

static void require(BOOL passes, const char *message) {
    if (!passes) {
        fprintf(stderr, "Private viewer: %s\n", message);
        exit(1);
    }
}

static void dispatchEventsUntil(NSDate *date) {
    NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:date
        inMode:NSDefaultRunLoopMode dequeue:YES];
    if (event) [NSApp sendEvent:event];
    [NSApp updateWindows];
}

static void requireKeyWindow(NSWindow *window, const char *action) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
    while (!(NSApp.isActive && window.isVisible && window.isKeyWindow) && deadline.timeIntervalSinceNow > 0) {
        // A run loop alone does not dispatch AppKit activation or window events.
        dispatchEventsUntil([NSDate dateWithTimeIntervalSinceNow:0.025]);
    }
    if (!(NSApp.isActive && window.isVisible && window.isKeyWindow)) {
        fprintf(stderr, "%s: active=%d visible=%d key=%d onActiveSpace=%d, key window=%ld, expected=%ld\n",
                action, NSApp.isActive, window.isVisible, window.isKeyWindow, window.isOnActiveSpace,
                (long)NSApp.keyWindow.windowNumber, (long)window.windowNumber);
        exit(1);
    }
}

static int32_t checkStealth(NSWindow *window, BOOL enabled, BOOL useMask) {
    int32_t status = copilot_private_viewer_prepare((__bridge void *)window, NULL, enabled, useMask);
    NSArray *info = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow,
                                                                 (CGWindowID)window.windowNumber));
    NSDictionary *entry = info.firstObject;
    if (entry) {
        require([entry[(__bridge NSString *)kCGWindowNumber] integerValue] == window.windowNumber &&
                [entry[(__bridge NSString *)kCGWindowOwnerPID] intValue] == NSProcessInfo.processInfo.processIdentifier,
                "WindowServer returned the wrong window for the Stealth check");
    }
    NSNumber *sharing = entry[(__bridge NSString *)kCGWindowSharingState];
    fprintf(stderr, "%s: native=%d AppKit=%lu WindowServer=%ld window=%ld visible=%d key=%d\n",
            enabled ? "Enable Stealth" : "Disable Stealth", (int)status,
            (unsigned long)window.sharingType, sharing ? (long)sharing.integerValue : -1L,
            (long)window.windowNumber, window.isVisible, window.isKeyWindow);
    NSView *frame = window.contentView.superview ?: window.contentView;
    CALayer *mask = frame.layer.mask;
    if (enabled) {
        BOOL legacyProtected = (!sharing || sharing.integerValue == kCGWindowSharingNone) &&
                               window.sharingType == NSWindowSharingNone;
        if (useMask) {
            require([mask isKindOfClass:AVSampleBufferDisplayLayer.class] &&
                    ((AVSampleBufferDisplayLayer *)mask).preventsCapture,
                    "the default Stealth video mask is missing or capture-enabled");
            require((status == 0 && legacyProtected) || (status == 2 && !legacyProtected),
                    "the result does not describe the installed mask and reported legacy restriction");
        } else {
            require(!mask, "the disabled experimental mask is still installed");
            require((status == 0 && legacyProtected) || (status == -2 && !window.visible),
                    "the unmasked viewer is readable and still visible");
        }
    } else {
        require(status == 0 && !mask && window.opaque, "turning Stealth off did not restore the ordinary window");
        require(sharing && sharing.integerValue == kCGWindowSharingReadOnly,
                "WindowServer did not restore read-only access to the visible viewer");
    }
    return status;
}

@interface MarkerView : NSView
@property BOOL reversed;
@end
@implementation MarkerView
- (void)drawRect:(NSRect)dirty {
    NSRect left, right;
    NSDivideRect(self.bounds, &left, &right, NSWidth(self.bounds)/2, NSMinXEdge);
    [(self.reversed ? NSColor.blueColor : NSColor.redColor) setFill];
    NSRectFill(left);
    [(self.reversed ? NSColor.redColor : NSColor.blueColor) setFill];
    NSRectFill(right);
}
@end

enum { MarkerVisible = 0, MarkerAbsent = 1, ProbeFailed = 2, WindowNotListed, EmptyScreenshot, NoCaptureSource,
       NoConsent = 77 };

static BOOL containsMarker(CGImageRef image, BOOL reversed) {
    uint8_t rgba[16 * 8 * 4] = {0};
    CGColorSpaceRef rgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef context = CGBitmapContextCreate(rgba, 16, 8, 8, 16 * 4, rgb,
                                                  kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(rgb);
    require(context != NULL, "could not create the pixel probe bitmap");
    CGContextDrawImage(context, CGRectMake(0, 0, 16, 8), image);
    CGContextRelease(context);
    const uint8_t *red = &rgba[(4 * 16 + (reversed ? 12 : 4)) * 4];
    const uint8_t *blue = &rgba[(4 * 16 + (reversed ? 4 : 12)) * 4];
    return red[0] > 175 && red[1] < 90 && red[2] < 90 &&
           blue[0] < 90 && blue[1] < 90 && blue[2] > 175;
}

static int captureMarker(CGWindowID targetID, BOOL ownProcess, BOOL control) API_AVAILABLE(macos(14.4)) {
    __block int result = -1;
    void (^complete)(int, const char *, NSError *) = ^(int code, const char *stage, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            fprintf(stderr, "Pixel probe window=%u %s result=%d", targetID, stage, code);
            if (error) fprintf(stderr, " %s(%ld) %s", error.domain.UTF8String, (long)error.code,
                               error.localizedDescription.UTF8String);
            fputc('\n', stderr);
            result = code;
        });
    };
    void (^inspect)(SCShareableContent *, NSError *) = ^(SCShareableContent *content, NSError *error) {
        if (error || !content) { complete(ProbeFailed, error ? "enumeration error" : "nil enumeration", error); return; }
        SCWindow *target = nil;
        for (SCWindow *w in content.windows) if (w.windowID == targetID) { target = w; break; }
        if (!target) { complete(WindowNotListed, "window absent from enumeration", nil); return; }
        SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:target];
        SCStreamConfiguration *config = [SCStreamConfiguration new];
        config.width = 192;
        config.height = 128;
        config.showsCursor = NO;
        [SCScreenshotManager captureImageWithFilter:filter configuration:config
            completionHandler:^(CGImageRef image, NSError *captureError) {
                if (captureError) {
                    BOOL noSource = [captureError.domain isEqualToString:SCStreamErrorDomain] &&
                                    captureError.code == SCStreamErrorNoCaptureSource && !image;
                    complete(noSource ? NoCaptureSource : ProbeFailed, "screenshot error", captureError);
                } else if (!image) {
                    complete(EmptyScreenshot, "nil screenshot without error", nil);
                } else {
                    complete(containsMarker(image, control) ? MarkerVisible : MarkerAbsent, "captured pixels", nil);
                }
            }];
    };
    if (ownProcess) [SCShareableContent getCurrentProcessShareableContentWithCompletionHandler:inspect];
    else [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
                                                       completionHandler:inspect];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:4];
    while (result < 0 && deadline.timeIntervalSinceNow > 0)
        dispatchEventsUntil([NSDate dateWithTimeIntervalSinceNow:0.025]);
    if (result < 0) fprintf(stderr, "Viewer pixel capture timed out for window %u\n", targetID);
    return result < 0 ? ProbeFailed : result;
}

static int externalMarker(CGWindowID window, BOOL control) {
    NSTask *child = [NSTask new];
    child.executableURL = NSBundle.mainBundle.executableURL;
    child.arguments = @[@"--probe", [@(window) stringValue], control ? @"control" : @"viewer"];
    NSError *error = nil;
    if (![child launchAndReturnError:&error]) {
        fprintf(stderr, "Could not launch pixel probe: %s\n", error.localizedDescription.UTF8String);
        return ProbeFailed;
    }
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:6];
    while (child.running && deadline.timeIntervalSinceNow > 0)
        dispatchEventsUntil([NSDate dateWithTimeIntervalSinceNow:0.025]);
    if (child.running) {
        [child terminate];
        fprintf(stderr, "External probe timed out for window %u\n", window);
        return ProbeFailed;
    }
    if (child.terminationReason != NSTaskTerminationReasonExit) {
        fprintf(stderr, "External probe for window %u terminated by signal %d\n", window, child.terminationStatus);
        return ProbeFailed;
    }
    return child.terminationStatus;
}

static BOOL missingTargetFrame(int result) {
    return result == WindowNotListed || result == EmptyScreenshot || result == NoCaptureSource;
}

static int probe(CGWindowID window, BOOL ownProcess, BOOL control, const char *phase) API_AVAILABLE(macos(14.4)) {
    int result;
    for (int attempt = 1; attempt <= 2; attempt++) {
        fprintf(stderr, "%s %s window=%u attempt=%d\n", phase, control ? "control" : "viewer", window, attempt);
        result = ownProcess ? captureMarker(window, YES, control) : externalMarker(window, control);
        if (!missingTargetFrame(result) || attempt == 2) return result;
        NSDate *until = [NSDate dateWithTimeIntervalSinceNow:0.1];
        while (until.timeIntervalSinceNow > 0) dispatchEventsUntil(until);
    }
    return ProbeFailed;
}

static void checkPresentation(NSWindow *viewer, NSWindow *caller) {
    requireKeyWindow(viewer, "Open private viewer");
    require(viewer.screen == caller.screen && NSContainsRect(caller.screen.visibleFrame, viewer.frame),
            "the viewer is outside the caller's visible display");
    require((viewer.collectionBehavior & NSWindowCollectionBehaviorFullScreenAuxiliary) != 0,
            "the viewer cannot accompany a fullscreen host");
    require((viewer.collectionBehavior & NSWindowCollectionBehaviorMoveToActiveSpace) != 0,
            "the viewer does not follow the host's active Space");
    require(viewer.sharingType == NSWindowSharingReadOnly, "external capture is restricted with Stealth off");
    NSView *frameView = viewer.contentView.superview ?: viewer.contentView;
    require(viewer.isOpaque && !frameView.layer.mask, "the ordinary private viewer can be locally transparent");
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        if (argc == 4 && strcmp(argv[1], "--probe") == 0) {
            // This child owns no windows and never asks for permission. CI can
            // exercise the same pixels through the per-process API without TCC.
            if (!CGPreflightScreenCaptureAccess()) return NoConsent;
            if (@available(macOS 14.4, *))
                return captureMarker((CGWindowID)strtoul(argv[2], NULL, 10), NO, strcmp(argv[3], "control") == 0);
            return ProbeFailed;
        }
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app finishLaunching];
        NSWindow *caller = [[NSWindow alloc] initWithContentRect:NSMakeRect(150, 150, 680, 420)
            styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        NSWindow *viewer = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 480, 280)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
        viewer.contentView = [[MarkerView alloc] initWithFrame:viewer.contentView.bounds];
        MarkerView *controlMarker = [[MarkerView alloc] initWithFrame:caller.contentView.bounds];
        controlMarker.reversed = YES;
        caller.contentView = controlMarker;
        [caller center];
        [caller makeKeyAndOrderFront:nil];
        if (@available(macOS 14.0, *)) [app activate];
        else [app activateIgnoringOtherApps:YES];
        requireKeyWindow(caller, "Focus host workspace before clicking Open private viewer");
        require(caller.screen != nil, "the test requires an attached Mac display");

        void *panel = (__bridge void *)viewer;
        void *owner = (__bridge void *)caller;
        require(copilot_private_viewer_prepare(panel, NULL, 0, 0) == 0, "hidden preparation failed");
        require(!viewer.isVisible && viewer.sharingType == NSWindowSharingReadOnly,
                "a token check must honor Stealth and leave the viewer hidden");
        NSImageView *tileIcon = (NSImageView *)viewer.dockTile.contentView;
        require([tileIcon isKindOfClass:NSImageView.class] && tileIcon.image != nil &&
                tileIcon != viewer.contentView, "the minimized viewer needs a static icon before its first show");
        require(copilot_private_viewer_prepare(panel, owner, 0, 0) == 0, "opening from the host failed");
        checkPresentation(viewer, caller);

        NSRect custom = NSMakeRect(NSMinX(caller.screen.visibleFrame) + 24,
                                   NSMinY(caller.screen.visibleFrame) + 36, 360, 250);
        [viewer setFrame:custom display:YES];
        [caller makeKeyAndOrderFront:nil];
        require(copilot_private_viewer_prepare(panel, owner, 0, 0) == 0, "refocusing the viewer failed");
        checkPresentation(viewer, caller);
        require(NSEqualRects(viewer.frame, custom), "refocusing reset the user's position or size");

        [viewer orderOut:nil];
        [viewer setFrameOrigin:NSMakePoint(-10000, -10000)];
        [caller makeKeyAndOrderFront:nil];
        require(copilot_private_viewer_prepare(panel, owner, 0, 0) == 0, "reopening the existing viewer failed");
        checkPresentation(viewer, caller);
        if (@available(macOS 14.4, *)) {
            [caller display];
            [viewer display];
            [CATransaction flush];
            CGWindowID target = (CGWindowID)viewer.windowNumber;
            CGWindowID control = (CGWindowID)caller.windowNumber;
            int baseline = probe(target, NO, NO, "Initial calibration");
            BOOL ownProcess = baseline == NoConsent;
            if (ownProcess) baseline = probe(target, YES, NO, "Initial calibration");
            fprintf(stderr, "Calibrating %s pixel probe: baseline=%d\n",
                    ownProcess ? "current-process ScreenCaptureKit" : "external ScreenCaptureKit", baseline);
            require(baseline == MarkerVisible, "initial capture did not contain the viewer's red/blue marker");
            require(probe(control, ownProcess, YES, "Initial calibration") == MarkerVisible,
                    "initial capture did not contain the unprotected caller's blue/red marker");
            for (int cycle = 0; cycle < 2; cycle++) {
                fprintf(stderr, "Beginning Stealth cycle %d\n", cycle + 1);
                NSRect previous = viewer.frame;
                checkStealth(viewer, YES, YES);
                require(viewer.isVisible && viewer.isKeyWindow && NSEqualRects(viewer.frame, previous),
                        "enabling the normal Stealth mask hid, moved, resized or defocused the viewer");
                [CATransaction flush];
                int on = probe(target, ownProcess, NO, "Stealth on");
                fprintf(stderr, "Cycle %d: Stealth on, ScreenCaptureKit marker result=%d\n", cycle + 1, on);
                require(on != MarkerVisible, "the calibrated recorder still sees the marker with the mask installed");
                require(on == MarkerAbsent || missingTargetFrame(on), "the masked viewer probe failed");
                require(probe(control, ownProcess, YES, "Stealth on") == MarkerVisible,
                        "the recorder could not read the unprotected caller while the viewer was masked");
                require(viewer.isKeyWindow, "the control probe took focus from the viewer");
                checkStealth(viewer, NO, NO);
                int off = probe(target, ownProcess, NO, "Stealth off");
                fprintf(stderr, "Cycle %d: Stealth off, ScreenCaptureKit marker result=%d\n", cycle + 1, off);
                require(off == MarkerVisible, "disabling Stealth did not restore the visible marker");
            }
            // The explicit opt-out from the AV mask has only the legacy flag.
            // A positively readable surface must not continue to show the track.
            int32_t unmasked = checkStealth(viewer, YES, NO);
            require(copilot_private_viewer_prepare(panel, owner, 0, 0) == 0,
                    "could not reopen the viewer after turning off legacy-only protection");
            if (unmasked == -2) requireKeyWindow(viewer, "Reopen after unconfirmed legacy-only protection");
            checkStealth(viewer, NO, NO);
        } else {
            require(NO, "the capture smoke requires a macOS 14.4 or later runner");
        }
        require(viewer.isVisible && viewer.isKeyWindow, "the Stealth toggle hid or defocused the viewer");
        require([viewer.dockTile.contentView isKindOfClass:NSImageView.class] &&
                ((NSImageView *)viewer.dockTile.contentView).image != nil, "Stealth changes lost the private Dock tile");
        puts("Verified viewer placement, resize, reopen, and Stealth on/off");
    }
    return 0;
}
