// Exercise the normal ScreenCaptureKit start and stop without touching a real display or recording audio.
#import <CoreGraphics/CoreGraphics.h>
#include <stdbool.h>
static bool screenPreflight;
static bool FixturePreflight(void) { return screenPreflight; }
#define CGPreflightScreenCaptureAccess FixturePreflight
#import "audio.m"
#undef CGPreflightScreenCaptureAccess
#import <objc/runtime.h>
#include <assert.h>
#include <stdio.h>

static NSError *enumerationError, *outputError, *startupError;
static NSUInteger enumerations, filters, outputs, starts, stops;
static id selectedDisplay;

@interface FixtureDisplay : NSObject
@end
@implementation FixtureDisplay
- (CGDirectDisplayID)displayID { return 17; }
@end

@interface FixtureContent : NSObject
@end
@implementation FixtureContent
- (NSArray *)displays { return @[selectedDisplay]; }
@end

static void Enumerate(id self, SEL cmd, BOOL excludeDesktop, BOOL onScreenOnly,
                      void (^completion)(SCShareableContent *, NSError *)) {
    enumerations++;
    completion(enumerationError ? nil : (id)[FixtureContent new], enumerationError);
}

@interface FixtureFilter : NSObject
@end
@implementation FixtureFilter
- (instancetype)initWithDisplay:(SCDisplay *)display excludingApplications:(NSArray *)apps exceptingWindows:(NSArray *)windows {
    assert((id)display == selectedDisplay && apps.count == 0 && windows.count == 0);
    filters++;
    return [super init];
}
@end

@interface FixtureStream : NSObject
@end
@implementation FixtureStream
- (instancetype)initWithFilter:(SCContentFilter *)filter configuration:(SCStreamConfiguration *)config delegate:(id)delegate {
    assert([(id)filter isKindOfClass:FixtureFilter.class] && delegate);
    assert(config.capturesAudio && !config.excludesCurrentProcessAudio && config.sampleRate == 48000 && config.channelCount == 2);
    SCStreamConfiguration *defaults = [SCStreamConfiguration new];
    assert(config.width == defaults.width && config.height == defaults.height && config.showsCursor == defaults.showsCursor);
    assert(CMTimeCompare(config.minimumFrameInterval, defaults.minimumFrameInterval) == 0);
    return [super init];
}
- (BOOL)addStreamOutput:(id)owner type:(SCStreamOutputType)type sampleHandlerQueue:(dispatch_queue_t)queue error:(NSError **)error {
    assert(owner && queue && type == SCStreamOutputTypeAudio);
    outputs++;
    if (outputError && error) *error = outputError;
    return !outputError;
}
- (void)startCaptureWithCompletionHandler:(void (^)(NSError *))completed {
    starts++;
    completed(startupError);
}
- (void)stopCaptureWithCompletionHandler:(void (^)(NSError *))completed { stops++; completed(nil); }
- (BOOL)removeStreamOutput:(id)owner type:(SCStreamOutputType)type error:(NSError **)error {
    assert(type == SCStreamOutputTypeAudio); return YES;
}
@end

static id AllocateFilter(id object, SEL selector) NS_RETURNS_RETAINED;
static id AllocateFilter(id object, SEL selector) { return [FixtureFilter alloc]; }
static id AllocateStream(id object, SEL selector) NS_RETURNS_RETAINED;
static id AllocateStream(id object, SEL selector) { return [FixtureStream alloc]; }
static void ReplaceClassMethod(Class cls, SEL method, IMP replacement) {
    Method original = class_getClassMethod(cls, method);
    assert(original);
    class_replaceMethod(object_getClass(cls), method, replacement, method_getTypeEncoding(original));
}
static void IgnoreSamples(void *context, bool mic, const float *data, size_t count, uint32_t rate, uint16_t channels) {}
static void UnexpectedError(void *context, const char *error) { assert(!"unexpected asynchronous audio error"); }
static NSString *Capture(void) {
    char *failure = NULL;
    void *handle = copilot_audio_start(NULL, true, &enumerations, IgnoreSamples, UnexpectedError, &failure);
    NSString *message = failure ? [NSString stringWithUTF8String:failure] : nil;
    copilot_audio_free(failure);
    assert((handle != NULL) == (message == nil));
    if (handle) copilot_audio_stop(handle);
    return message;
}

int main(void) {
    @autoreleasepool {
        selectedDisplay = [FixtureDisplay new];
        ReplaceClassMethod(SCShareableContent.class, @selector(getShareableContentExcludingDesktopWindows:onScreenWindowsOnly:completionHandler:), (IMP)Enumerate);
        ReplaceClassMethod(SCContentFilter.class, @selector(alloc), (IMP)AllocateFilter);
        ReplaceClassMethod(SCStream.class, @selector(alloc), (IMP)AllocateStream);

        // The real capture operation decides. A negative passive preflight must still allow it.
        screenPreflight = false;
        assert(!Capture());
        screenPreflight = true;
        assert(!Capture());
        assert(enumerations == 2 && filters == 2 && outputs == 2 && starts == 2 && stops == 2);

        NSError *declined = [NSError errorWithDomain:SCStreamErrorDomain code:SCStreamErrorUserDeclined userInfo:nil];
        NSError *wrapped = [NSError errorWithDomain:NSCocoaErrorDomain code:NSFileReadUnknownError
                                           userInfo:@{NSUnderlyingErrorKey:declined}];
        NSError *sonoma = [NSError errorWithDomain:@"Error requesting user permission" code:0 userInfo:nil];
        NSError *reported = [NSError errorWithDomain:SCStreamErrorDomain code:SCStreamErrorInternalError
                                            userInfo:@{NSLocalizedDescriptionKey:@"The operation could not be completed. (Error requesting user permission error 0.)"}];
        enumerationError = declined;
        assert([Capture() hasPrefix:@"macos_audio_permission:system_audio "]);
        assert(filters == 2 && starts == 2);
        enumerationError = nil;
        for (NSError *error in @[wrapped, sonoma, reported]) {
            startupError = error;
            assert([Capture() hasPrefix:@"macos_audio_permission:system_audio "]);
        }
        startupError = nil;
        NSError *disconnected = [NSError errorWithDomain:@"AudioFixture" code:0
                                                userInfo:@{NSLocalizedDescriptionKey:@"Display disconnected"}];
        outputError = disconnected;
        NSString *result = Capture();
        assert([result containsString:@"configure system audio"] && [result containsString:@"AudioFixture, 0"] && ![result containsString:@"permission:"]);
        outputError = nil;
        startupError = disconnected;
        result = Capture();
        assert([result containsString:@"start system audio"] && [result containsString:@"Display disconnected"] && ![result containsString:@"permission:"]);
        puts("Normal system capture uses only its audio output, default video settings, real consent results and stage-specific errors.");
    }
    return 0;
}
