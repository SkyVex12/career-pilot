// Exercises the production start/stop paths with synthetic picker and stream objects.
// No display enumeration, consent dialog, microphone or system audio is used on this Mac.
#import "audio.m"
#import <objc/runtime.h>
#include <assert.h>
#include <stdio.h>

API_AVAILABLE(macos(14.0))
@interface FixturePicker : NSObject
@property BOOL active;
@property (strong) SCContentSharingPickerConfiguration *defaultConfiguration;
@property (strong) id<SCContentSharingPickerObserver> observer;
@property (strong) SCStream *configuredStream;
@property NSInteger presentations;
@end
@implementation FixturePicker
- (BOOL)isActive { return self.active; }
- (void)addObserver:(id<SCContentSharingPickerObserver>)observer {
    assert(NSThread.isMainThread && !self.observer); self.observer = observer;
}
- (void)removeObserver:(id<SCContentSharingPickerObserver>)observer {
    assert(NSThread.isMainThread && self.observer == observer); self.observer = nil;
}
- (void)presentPickerUsingContentStyle:(SCShareableContentStyle)style {
    assert(NSThread.isMainThread && self.active && style == SCShareableContentStyleDisplay);
    assert(self.defaultConfiguration.allowedPickerModes == SCContentSharingPickerModeSingleDisplay);
    self.presentations++;
}
- (void)setConfiguration:(SCContentSharingPickerConfiguration *)configuration forStream:(SCStream *)stream {
    assert(NSThread.isMainThread && stream);
    if (configuration) assert(configuration.allowedPickerModes == SCContentSharingPickerModeSingleDisplay);
    self.configuredStream = configuration ? stream : nil;
}
@end

static FixturePicker *picker API_AVAILABLE(macos(14.0));
static NSError *configurationError, *startupError;

@interface FixtureStream : NSObject
@property (strong) SCContentFilter *filter;
@property BOOL audioOnly, started;
@property NSInteger updates, outputs;
@end
@implementation FixtureStream
- (instancetype)initWithFilter:(SCContentFilter *)filter configuration:(SCStreamConfiguration *)configuration delegate:(id<SCStreamDelegate>)delegate {
    self = [super init];
    if (self) {
        self.filter = filter;
        self.audioOnly = configuration.capturesAudio && !configuration.excludesCurrentProcessAudio;
    }
    return self;
}
- (BOOL)addStreamOutput:(id)owner type:(SCStreamOutputType)type sampleHandlerQueue:(dispatch_queue_t)queue error:(NSError **)error {
    assert(type == SCStreamOutputTypeAudio && self.audioOnly && owner && queue);
    if (configurationError) {
        if (error) *error = configurationError;
        return NO;
    }
    self.outputs++;
    return YES;
}
- (void)startCaptureWithCompletionHandler:(void (^)(NSError *))handler {
    assert(self.outputs == 1 && self.filter);
    if (@available(macOS 14.0, *)) assert(NSThread.isMainThread && picker.configuredStream == (id)self);
    self.started = !startupError;
    handler(startupError);
}
- (void)updateContentFilter:(SCContentFilter *)filter completionHandler:(void (^)(NSError *))handler {
    assert(NSThread.isMainThread && self.started && filter);
    self.filter = filter;
    self.updates++;
    handler(nil);
}
- (void)stopCaptureWithCompletionHandler:(void (^)(NSError *))handler {
    self.started = NO; handler(nil);
}
- (BOOL)removeStreamOutput:(id)owner type:(SCStreamOutputType)type error:(NSError **)error {
    assert(type == SCStreamOutputTypeAudio); return YES;
}
@end

static NSUInteger enumerations;
API_AVAILABLE(macos(14.0)) static id Shared(id object, SEL selector) { return picker; }
static id AllocateStream(id object, SEL selector) NS_RETURNS_RETAINED;
static id AllocateStream(id object, SEL selector) { return [FixtureStream alloc]; }
static void DenyEnumeration(id self, SEL method, BOOL skipDesktop, BOOL onScreenOnly,
                            void (^completion)(SCShareableContent *, NSError *)) {
    enumerations++;
    completion(nil, [NSError errorWithDomain:SCStreamErrorDomain code:SCStreamErrorUserDeclined userInfo:nil]);
}

static void SetClassMethod(Class cls, SEL method, IMP implementation) {
    Method original = class_getClassMethod(cls, method);
    assert(original);
    // Replace on this class, preserving an inherited +alloc on NSObject.
    class_replaceMethod(object_getClass(cls), method, implementation, method_getTypeEncoding(original));
}
static void IgnoreSamples(void *context, bool mic, const float *samples, size_t count, uint32_t rate, uint16_t channels) {}
static void IgnoreError(void *context, const char *error) { assert(!"unexpected audio error"); }

@interface StartResult : NSObject
@property void *handle;
@property (copy) NSString *message;
@property BOOL done;
@end
@implementation StartResult
@end

static StartResult *Begin(BOOL explicitChoice) {
    StartResult *result = [StartResult new];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char *failure = NULL;
        void *handle = (explicitChoice ? copilot_audio_start_with_picker : copilot_audio_start)(
            NULL, true, (__bridge void *)result, IgnoreSamples, IgnoreError, &failure);
        NSString *message = failure ? [NSString stringWithUTF8String:failure] : nil;
        copilot_audio_free(failure);
        dispatch_async(dispatch_get_main_queue(), ^{ result.handle = handle; result.message = message; result.done = YES; });
    });
    return result;
}
static void Wait(BOOL (^ready)(void)) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:6];
    while (!ready() && deadline.timeIntervalSinceNow > 0)
        [[NSRunLoop mainRunLoop] runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    assert(ready());
}

API_AVAILABLE(macos(14.0))
static NSString *FailAfterSelection(NSError *error, BOOL configuring) {
    NSInteger nextPresentation = picker.presentations + 1;
    if (configuring) configurationError = error;
    else startupError = error;
    StartResult *result = Begin(YES);
    Wait(^BOOL { return picker.presentations == nextPresentation; });
    [picker.observer contentSharingPicker:(id)picker didUpdateWithFilter:(id)[NSObject new] forStream:nil];
    Wait(^BOOL { return result.done; });
    configurationError = nil;
    startupError = nil;
    assert(!result.handle && result.message && !picker.active && !picker.configuredStream && !picker.observer);
    assert(picker.presentations == nextPresentation && enumerations == 1);
    return result.message;
}

API_AVAILABLE(macos(14.0))
static void TestPicker(void) {
    picker = [FixturePicker new];
    SCContentSharingPickerConfiguration *previous = [SCContentSharingPickerConfiguration new];
    picker.defaultConfiguration = previous;
    SetClassMethod(SCContentSharingPicker.class, @selector(sharedPicker), (IMP)Shared);
    SetClassMethod(SCStream.class, @selector(alloc), (IMP)AllocateStream);
    SetClassMethod(SCShareableContent.class, @selector(getShareableContentExcludingDesktopWindows:onScreenWindowsOnly:completionHandler:),
                   (IMP)DenyEnumeration);
    StartResult *ordinary = Begin(NO);
    Wait(^BOOL { return ordinary.done; });
    assert(!ordinary.handle && [ordinary.message containsString:@"macos_audio_permission:system_audio"]);
    assert(enumerations == 1 && !picker.presentations && !picker.observer);

    StartResult *canceled = Begin(YES);
    Wait(^BOOL { return picker.presentations == 1; });
    assert(enumerations == 1);
    id<SCContentSharingPickerObserver> first = picker.observer;
    [first contentSharingPicker:(id)picker didCancelForStream:nil];
    Wait(^BOOL { return canceled.done; });
    assert(!canceled.handle && [canceled.message hasPrefix:@"macos_audio_picker:cancelled "]);
    assert(!picker.observer && !picker.active && picker.defaultConfiguration == previous);

    StartResult *chosen = Begin(YES);
    Wait(^BOOL { return picker.presentations == 2; });
    id<SCContentSharingPickerObserver> second = picker.observer;
    assert(second != first && !chosen.done);
    SCContentFilter *selected = (id)[NSObject new], *other = (id)[NSObject new];
    [first contentSharingPicker:(id)picker didUpdateWithFilter:other forStream:nil];
    [second contentSharingPicker:(id)picker didUpdateWithFilter:selected forStream:nil];
    Wait(^BOOL { return chosen.done && picker.configuredStream != nil; });
    FixtureStream *stream = (id)picker.configuredStream;
    assert(chosen.handle && !chosen.message && stream.filter == selected && stream.started && stream.outputs == 1);
    assert(enumerations == 1 && picker.active);

    // Canceling a replacement and events for other streams leave the current source intact.
    [second contentSharingPicker:(id)picker didCancelForStream:(id)stream];
    [second contentSharingPicker:(id)picker didUpdateWithFilter:other forStream:(id)[NSObject new]];
    [second contentSharingPicker:(id)picker didUpdateWithFilter:other forStream:(id)stream];
    Wait(^BOOL { return stream.updates > 0; });
    assert(stream.updates == 1 && stream.filter == other && stream.started);
    __block BOOL stopped = NO;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
        copilot_audio_stop(chosen.handle);
        dispatch_async(dispatch_get_main_queue(), ^{ stopped = YES; });
    });
    Wait(^BOOL { return stopped; });
    assert(!stream.started && !picker.observer && !picker.active && !picker.configuredStream);
    assert(picker.defaultConfiguration == previous && picker.presentations == 2 && enumerations == 1);

    NSError *consent = [NSError errorWithDomain:SCStreamErrorDomain code:SCStreamErrorUserDeclined userInfo:nil];
    NSError *sonoma = [NSError errorWithDomain:@"Error requesting user permission" code:0 userInfo:nil];
    NSError *wrapped = [NSError errorWithDomain:NSCocoaErrorDomain code:NSFileReadUnknownError
                                        userInfo:@{NSUnderlyingErrorKey: consent}];
    NSError *reported = [NSError errorWithDomain:SCStreamErrorDomain code:SCStreamErrorInternalError
                                         userInfo:@{NSLocalizedDescriptionKey: @"The operation couldn’t be completed. (Error requesting user permission error 0.)"}];
    StartResult *unavailable = Begin(YES);
    Wait(^BOOL { return picker.presentations == 3; });
    [picker.observer contentSharingPickerStartDidFailWithError:consent];
    Wait(^BOOL { return unavailable.done; });
    assert(!unavailable.handle && [unavailable.message hasPrefix:@"macos_audio_picker:capture_failed Could not open"]);
    assert(![unavailable.message containsString:@"selected a display"] && !picker.observer && !picker.active);
    for (NSError *problem in @[consent, sonoma, wrapped, reported]) {
        NSString *message = FailAfterSelection(problem, NO);
        assert([message hasPrefix:@"macos_audio_picker:permission_failed "]);
        assert(![message containsString:@"macos_audio_picker:system_audio"] && ![message containsString:@"macos_audio_permission:"]);
    }
    NSError *hardware = [NSError errorWithDomain:@"AudioFixture" code:0
                                         userInfo:@{NSLocalizedDescriptionKey: @"Display disconnected"}];
    for (NSNumber *configuring in @[@NO, @YES]) {
        NSString *message = FailAfterSelection(hardware, configuring.boolValue);
        assert([message hasPrefix:@"macos_audio_picker:capture_failed "] && [message containsString:@"Display disconnected"]);
        assert([message containsString:@"AudioFixture, 0"] && ![message containsString:@"permission"]);
    }
    assert(picker.defaultConfiguration == previous);
}

int main(void) {
    @autoreleasepool {
        if (@available(macOS 14.0, *)) TestPicker();
        puts("macOS picker binding, cancellation, audio-only output, source changes, startup failures and cleanup passed.");
    }
    return 0;
}
