// The capture bridge writes JSON for Rust and asks for permissions independently.
// Stub TCC/ScreenCaptureKit only inside this test process, so it can run without hardware or prompts.
#import "audio.m"
#import <objc/runtime.h>
#import <assert.h>
#import <stdio.h>

static unsigned micRequests, systemRequests;

static AVAuthorizationStatus DenyMicrophone(id self, SEL cmd, AVMediaType media) {
    assert([media isEqualToString:AVMediaTypeAudio]);
    micRequests++;
    return AVAuthorizationStatusDenied;
}

static void DenySystem(id self, SEL cmd, BOOL skipDesktop, BOOL onScreenOnly,
                       void (^completion)(SCShareableContent *, NSError *)) {
    systemRequests++;
    completion(nil, [NSError errorWithDomain:@"CoRubyAudioTest" code:1 userInfo:nil]);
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
        Method system = class_getClassMethod([SCShareableContent class],
            @selector(getShareableContentExcludingDesktopWindows:onScreenWindowsOnly:completionHandler:));
        assert(mic && system);
        method_setImplementation(mic, (IMP)DenyMicrophone);
        method_setImplementation(system, (IMP)DenySystem);
        char *failure = NULL;
        assert(!copilot_audio_start("test-mic", false, &micRequests, IgnoreSamples, IgnoreError, &failure));
        assert(micRequests == 1 && systemRequests == 0 && failure && strstr(failure, "Microphone"));
        copilot_audio_free(failure);
        failure = NULL;
        assert(!copilot_audio_start(NULL, true, &systemRequests, IgnoreSamples, IgnoreError, &failure));
        assert(micRequests == 1 && systemRequests == 1 && failure && strstr(failure, "Screen Recording"));
        copilot_audio_free(failure);
        puts("Mac device JSON and independent microphone/system-audio requests passed.");
    }
    return 0;
}
