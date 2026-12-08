// Only this test process substitutes TCC/ScreenCaptureKit responses. It never requests access.
#import <CoreGraphics/CoreGraphics.h>
#include <stdbool.h>
static bool screenGrant;
static bool TestScreenPreflight(void) { return screenGrant; }
#define CGPreflightScreenCaptureAccess TestScreenPreflight
#import "audio.m"
#undef CGPreflightScreenCaptureAccess
#import <objc/runtime.h>
#import <assert.h>
#import <stdio.h>

static unsigned micRequests, systemRequests;
static AVAuthorizationStatus micStatus = AVAuthorizationStatusNotDetermined;
static BOOL grantMicRequest;
static NSError *systemError;

static AVAuthorizationStatus MicrophoneStatus(id self, SEL cmd, AVMediaType media) {
    assert([media isEqualToString:AVMediaTypeAudio]);
    return micStatus;
}
static void RequestMicrophone(id self, SEL cmd, AVMediaType media, void (^completion)(BOOL)) {
    assert([media isEqualToString:AVMediaTypeAudio]);
    micRequests++;
    micStatus = grantMicRequest ? AVAuthorizationStatusAuthorized : AVAuthorizationStatusDenied;
    completion(grantMicRequest);
}
static void ShareableContent(id self, SEL cmd, BOOL skipDesktop, BOOL onScreenOnly,
                             void (^completion)(SCShareableContent *, NSError *)) {
    systemRequests++;
    completion(nil, systemError);
}

static void IgnoreSamples(void *context, bool mic, const float *samples, size_t count, uint32_t rate, uint16_t channels) {}
static void IgnoreError(void *context, const char *error) {}

int main(void) {
    @autoreleasepool {
        NSArray *rows = @[DeviceRow(@"one", @"Default", 11, 11), DeviceRow(@"two", @"Other", 12, 11)];
        NSData *json = [NSJSONSerialization dataWithJSONObject:rows options:0 error:NULL];
        NSArray *decoded = [NSJSONSerialization JSONObjectWithData:json options:0 error:NULL];
        assert(decoded.count == 2);
        for (NSDictionary *row in decoded) {
            assert(CFGetTypeID((__bridge CFTypeRef)row[@"is_default"]) == CFBooleanGetTypeID());
        }
        assert([decoded[0][@"is_default"] boolValue] && ![decoded[1][@"is_default"] boolValue]);
        assert([decoded[0][@"id"] isEqualToString:@"coreaudio:one"]);

        Method mic = class_getClassMethod([AVCaptureDevice class], @selector(authorizationStatusForMediaType:));
        Method request = class_getClassMethod([AVCaptureDevice class], @selector(requestAccessForMediaType:completionHandler:));
        Method system = class_getClassMethod([SCShareableContent class],
            @selector(getShareableContentExcludingDesktopWindows:onScreenWindowsOnly:completionHandler:));
        assert(mic && request && system);
        method_setImplementation(mic, (IMP)MicrophoneStatus);
        method_setImplementation(request, (IMP)RequestMicrophone);
        method_setImplementation(system, (IMP)ShareableContent);

        assert(copilot_audio_microphone_authorization() == AVAuthorizationStatusNotDetermined);
        assert(!copilot_audio_system_preflight());
        screenGrant = true;
        assert(copilot_audio_system_preflight());
        screenGrant = false;
        assert(micRequests == 0 && systemRequests == 0);

        char *failure = NULL;
        assert(!copilot_audio_start("test-mic", false, &micRequests, IgnoreSamples, IgnoreError, &failure));
        assert(micRequests == 1 && systemRequests == 0 && failure && strstr(failure, "macos_audio_permission:microphone"));
        copilot_audio_free(failure);
        failure = NULL;
        assert(!copilot_audio_request_microphone(&failure));
        assert(micRequests == 1 && failure && strstr(failure, "macos_audio_permission:microphone"));
        copilot_audio_free(failure);
        failure = NULL;
        micStatus = AVAuthorizationStatusNotDetermined;
        grantMicRequest = YES;
        assert(copilot_audio_request_microphone(&failure));
        assert(micRequests == 2 && !failure && copilot_audio_microphone_authorization() == AVAuthorizationStatusAuthorized);

        // A negative screen preflight must still allow the actual ScreenCaptureKit request.
        systemError = [NSError errorWithDomain:SCStreamErrorDomain code:SCStreamErrorUserDeclined userInfo:nil];
        assert(!copilot_audio_start(NULL, true, &systemRequests, IgnoreSamples, IgnoreError, &failure));
        assert(systemRequests == 1 && micRequests == 2 && failure && strstr(failure, "macos_audio_permission:system_audio"));
        copilot_audio_free(failure);
        failure = NULL;
        systemError = [NSError errorWithDomain:SCStreamErrorDomain code:SCStreamErrorInternalError
                                      userInfo:@{NSLocalizedDescriptionKey: @"Synthetic source disconnected"}];
        assert(!copilot_audio_start(NULL, true, &systemRequests, IgnoreSamples, IgnoreError, &failure));
        assert(systemRequests == 2 && failure && strstr(failure, "source disconnected") && !strstr(failure, "macos_audio_permission:"));
        copilot_audio_free(failure);
        puts("Mac audio passive status, independent consent, permission denials and device errors passed.");
    }
    return 0;
}
