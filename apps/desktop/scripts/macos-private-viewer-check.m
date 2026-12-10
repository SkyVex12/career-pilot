// Exercise the same AppKit entry point as a host opening the private viewer.
#import <AppKit/AppKit.h>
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

static void requireKeyWindow(NSWindow *window, const char *action) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
    while (!(NSApp.isActive && window.isVisible && window.isKeyWindow) && deadline.timeIntervalSinceNow > 0) {
        // A run loop alone does not dispatch AppKit activation or window events.
        NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny
            untilDate:[NSDate dateWithTimeIntervalSinceNow:0.025] inMode:NSDefaultRunLoopMode dequeue:YES];
        if (event) [NSApp sendEvent:event];
        [NSApp updateWindows];
    }
    if (!(NSApp.isActive && window.isVisible && window.isKeyWindow)) {
        fprintf(stderr, "%s: active=%d visible=%d key=%d onActiveSpace=%d, key window=%ld, expected=%ld\n",
                action, NSApp.isActive, window.isVisible, window.isKeyWindow, window.isOnActiveSpace,
                (long)NSApp.keyWindow.windowNumber, (long)window.windowNumber);
        exit(1);
    }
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
        require(copilot_private_viewer_prepare(panel, NULL, 1, 0) == 0 &&
                viewer.sharingType == NSWindowSharingNone, "enabling Stealth did not request protection");
        require(copilot_private_viewer_prepare(panel, NULL, 0, 0) == 0 &&
                viewer.sharingType == NSWindowSharingReadOnly, "disabling Stealth did not restore capture");
        require([viewer.dockTile.contentView isKindOfClass:NSImageView.class] &&
                ((NSImageView *)viewer.dockTile.contentView).image != nil, "Stealth changes lost the private Dock tile");
        puts("Verified viewer placement, resize, reopen, and Stealth on/off");
    }
    return 0;
}
