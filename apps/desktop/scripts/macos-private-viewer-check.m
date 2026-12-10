// Exercise the same AppKit entry point as a host opening the private viewer.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <QuartzCore/QuartzCore.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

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

static void printSharingState(NSWindow *window, const char *step, int32_t status) {
    NSArray *info = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow,
                                                                 (CGWindowID)window.windowNumber));
    NSNumber *sharing = [info.firstObject objectForKey:(__bridge NSString *)kCGWindowSharingState];
    fprintf(stderr, "%s: native=%d AppKit=%lu WindowServer=%ld window=%ld visible=%d key=%d\n",
            step, (int)status, (unsigned long)window.sharingType, sharing ? (long)sharing.integerValue : -1L,
            (long)window.windowNumber, window.isVisible, window.isKeyWindow);
}

static void checkStealth(NSWindow *viewer, BOOL enabled) {
    NSWindowSharingType expected = enabled ? NSWindowSharingNone : NSWindowSharingReadOnly;
    void *panel = (__bridge void *)viewer;
    int32_t status = copilot_private_viewer_prepare(panel, NULL, enabled, 0);
    printSharingState(viewer, enabled ? "Enable Stealth" : "Disable Stealth", status);
    // Mirror production's bounded retry between AppKit turns. Also log the
    // settled state before another write, to distinguish propagation from refusal.
    const unsigned delaysMS[] = {16, 32, 64, 128, 256};
    for (size_t i = 0; status == -6 && i < sizeof(delaysMS) / sizeof(delaysMS[0]); i++) {
        NSDate *until = [NSDate dateWithTimeIntervalSinceNow:delaysMS[i] / 1000.0];
        while (until.timeIntervalSinceNow > 0) dispatchEventsUntil(until);
        printSharingState(viewer, "Settled before retry", status);
        status = copilot_private_viewer_prepare(panel, NULL, enabled, 0);
        printSharingState(viewer, "Retried", status);
    }
    if (!enabled && (status != 0 || viewer.sharingType != expected)) {
        // CI diagnosis only. Keep the original transition failed even if an
        // alternative below works, so it must also be wired into the real app.
        [viewer orderOut:nil];
        int32_t hidden = copilot_private_viewer_prepare(panel, NULL, 0, 0);
        printSharingState(viewer, "Ordered out and retried", hidden);
        [viewer makeKeyAndOrderFront:nil];
        printSharingState(viewer, "Ordered back in", hidden);
        NSWindow *fresh = [[NSWindow alloc] initWithContentRect:viewer.frame
            styleMask:viewer.styleMask backing:NSBackingStoreBuffered defer:NO];
        int32_t rebuilt = copilot_private_viewer_prepare((__bridge void *)fresh, NULL, 0, 0);
        printSharingState(fresh, "Fresh window", rebuilt);
        require(NO, "disabling Stealth did not restore capture on the existing viewer");
    }
    require(status == 0, "the native Stealth transition failed");
    require(viewer.sharingType == expected, "AppKit did not retain the requested sharing type");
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

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app finishLaunching];
        NSWindow *caller = [[NSWindow alloc] initWithContentRect:NSMakeRect(150, 150, 680, 420)
            styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        NSWindow *viewer = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 480, 280)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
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
        // The optional video-layer mask is disabled here so this check verifies
        // the OS-level sharing preference without depending on a hardware decoder.
        checkStealth(viewer, YES);
        checkStealth(viewer, NO);
        require(viewer.isVisible && viewer.isKeyWindow, "the Stealth toggle hid or defocused the viewer");
        require([viewer.dockTile.contentView isKindOfClass:NSImageView.class] &&
                ((NSImageView *)viewer.dockTile.contentView).image != nil, "Stealth changes lost the private Dock tile");
        puts("Verified viewer placement, resize, reopen, and Stealth on/off");
    }
    return 0;
}
