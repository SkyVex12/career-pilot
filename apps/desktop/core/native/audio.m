// Native macOS 13 audio. No Core Audio process-tap symbols (14.2+) are linked.
#import <Foundation/Foundation.h>
#import <AVFoundation/AVFoundation.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import "output_route.h"
#import <Security/Security.h>
#include <math.h>
#include <stddef.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

typedef void (*SamplesFn)(void *, bool, const float *, size_t, uint32_t, uint16_t);
typedef void (*ErrorFn)(void *, const char *);
// 0 = a filtered stream and pinned route are ready, 1 = playback route unavailable,
// 2 = a running filtered stream failed, 3 = waiting for the specified original route.
typedef void (*IsolationFn)(void *, int, const char *);
// Only numerics cross this diagnostic boundary: stage, known domain, code, mic status, screen preflight.
typedef void (*DiagnosticFn)(void *, int, int, int32_t, int, bool);
enum { StageDiscovery = 1, StageOutput, StageStart, StageStop };
enum { DomainNone, DomainScreenCaptureKit, DomainOSStatus, DomainCocoa, DomainPOSIX, DomainAuthorization, DomainOther };

void copilot_audio_support_environment(uint32_t version[3], int *signing) {
    @autoreleasepool {
        NSOperatingSystemVersion os = NSProcessInfo.processInfo.operatingSystemVersion;
        version[0] = (uint32_t)os.majorVersion;
        version[1] = (uint32_t)os.minorVersion;
        version[2] = (uint32_t)os.patchVersion;
        *signing = 0;
        // Read the signature embedded in this executable, without opening a Keychain or checking trust.
        NSURL *exe = NSBundle.mainBundle.executableURL;
        SecStaticCodeRef binary = NULL;
        if (!exe || SecStaticCodeCreateWithPath((__bridge CFURLRef)exe, kSecCSDefaultFlags, &binary) != errSecSuccess) return;
        CFDictionaryRef information = NULL;
        if (SecCodeCopySigningInformation(binary, kSecCSSigningInformation, &information) == errSecSuccess && information) {
            CFNumberRef flags = CFDictionaryGetValue(information, kSecCodeInfoFlags);
            int value = 0;
            if (flags && CFGetTypeID(flags) == CFNumberGetTypeID() && CFNumberGetValue(flags, kCFNumberIntType, &value))
                *signing = (value & kSecCodeSignatureAdhoc) ? 1 : 2;
            CFRelease(information);
        }
        CFRelease(binary);
    }
}
static const int64_t StartWait = 30 * NSEC_PER_SEC;
static const int64_t StopWait = 5 * NSEC_PER_SEC;

static void Failure(char **out, NSString *message) {
    if (out) *out = strdup((message ?: @"Mac audio operation failed.").UTF8String);
}
// These two queries never request consent. The screen preflight cannot distinguish an
// audio-only grant from an app that has never asked. Only a real SCStream can decide.
int copilot_audio_microphone_authorization(void) {
    return (int)[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
}
bool copilot_audio_system_preflight(void) { return CGPreflightScreenCaptureAccess(); }

// Report the actual installed copy. A development executable may have no application bundle.
char *copilot_audio_bundle_path(int *readOnly) {
    @autoreleasepool {
        *readOnly = -1;
        NSURL *bundle = NSBundle.mainBundle.bundleURL;
        if (![bundle.pathExtension.lowercaseString isEqualToString:@"app"]) return NULL;
        NSNumber *volumeReadOnly = nil;
        if ([bundle getResourceValue:&volumeReadOnly forKey:NSURLVolumeIsReadOnlyKey error:NULL] && volumeReadOnly)
            *readOnly = volumeReadOnly.boolValue ? 1 : 0;
        return strdup(bundle.path.UTF8String);
    }
}

static NSError *AudioAuthorizationError(NSError *error, NSUInteger depth) {
    if (!error || depth >= 8) return nil;
    if ([error.domain isEqualToString:SCStreamErrorDomain] && error.code == SCStreamErrorUserDeclined) return error;
    // Some Sonoma releases wrap a permission request in a generic NSError with code zero.
    if (error.code == 0 && [error.domain caseInsensitiveCompare:@"Error requesting user permission"] == NSOrderedSame) return error;
    if ([error.localizedDescription rangeOfString:@"Error requesting user permission error 0\\b"
                                          options:NSCaseInsensitiveSearch | NSRegularExpressionSearch].location != NSNotFound) return error;
    for (NSError *underlying in error.underlyingErrors) {
        NSError *cause = AudioAuthorizationError(underlying, depth + 1);
        if (cause) return cause;
    }
    return nil;
}
static void CaptureDiagnostic(DiagnosticFn callback, void *context, int stage, NSError *error) {
    if (!callback) return;
    NSError *cause = AudioAuthorizationError(error, 0) ?: error;
    int domain = DomainNone;
    if (cause && cause.code >= INT32_MIN && cause.code <= INT32_MAX) {
        if ([cause.domain isEqualToString:SCStreamErrorDomain]) domain = DomainScreenCaptureKit;
        else if ([cause.domain isEqualToString:NSOSStatusErrorDomain]) domain = DomainOSStatus;
        else if ([cause.domain isEqualToString:NSCocoaErrorDomain]) domain = DomainCocoa;
        else if ([cause.domain isEqualToString:NSPOSIXErrorDomain]) domain = DomainPOSIX;
        else if ([cause.domain caseInsensitiveCompare:@"Error requesting user permission"] == NSOrderedSame) domain = DomainAuthorization;
        else domain = DomainOther;
    }
    callback(context, stage, domain, domain ? (int32_t)cause.code : 0, copilot_audio_microphone_authorization(), copilot_audio_system_preflight());
}
static NSString *SystemAudioFailure(NSString *operation, NSError *problem) {
    if (!problem) return operation;
    NSError *authorization = AudioAuthorizationError(problem, 0);
    NSError *cause = authorization ?: problem.underlyingErrors.firstObject;
    NSBundle *bundle = NSBundle.mainBundle;
    // Keep diagnostic metadata local. Never log window names, media, or NSError.userInfo.
    NSLog(@"CoRuby system audio: %@; error=%@ (%ld); underlying=%@ (%ld); screen preflight=%d; bundle=%@; path=%@",
          operation, problem.domain, (long)problem.code, cause.domain ?: @"none", (long)cause.code,
          copilot_audio_system_preflight(), bundle.bundleIdentifier, bundle.bundlePath.stringByAbbreviatingWithTildeInPath);
    if (authorization) return @"macos_audio_permission:system_audio macOS blocked system audio for this copy of CoRuby.";
    return [NSString stringWithFormat:@"%@: %@ (%@, %ld)", operation, problem.localizedDescription, problem.domain, (long)problem.code];
}
static NSString *Status(NSString *operation, OSStatus status) {
    return [NSString stringWithFormat:@"%@ (Core Audio error %d).", operation, (int)status];
}
static NSString *DeviceString(AudioDeviceID device, AudioObjectPropertySelector selector) {
    AudioObjectPropertyAddress address = { selector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    CFStringRef value = NULL;
    UInt32 size = sizeof(value);
    if (AudioObjectGetPropertyData(device, &address, 0, NULL, &size, &value) != noErr || !value) return nil;
    return CFBridgingRelease(value);
}
static AudioDeviceID DefaultDevice(bool output) {
    AudioObjectPropertyAddress address = { output ? kAudioHardwarePropertyDefaultOutputDevice : kAudioHardwarePropertyDefaultInputDevice,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    AudioDeviceID device = kAudioObjectUnknown;
    UInt32 size = sizeof(device);
    AudioObjectGetPropertyData(kAudioObjectSystemObject, &address, 0, NULL, &size, &device);
    return device;
}
static NSArray<NSNumber *> *Devices(bool output) {
    AudioObjectPropertyAddress address = { kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &address, 0, NULL, &size) != noErr || size == 0) return @[];
    NSMutableData *data = [NSMutableData dataWithLength:size];
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &address, 0, NULL, &size, data.mutableBytes) != noErr) return @[];
    AudioDeviceID *devices = data.mutableBytes;
    NSMutableArray<NSNumber *> *result = [NSMutableArray array];
    for (UInt32 i = 0; i < size / sizeof(AudioDeviceID); i++) {
        AudioObjectPropertyAddress streams = { kAudioDevicePropertyStreams,
            output ? kAudioDevicePropertyScopeOutput : kAudioDevicePropertyScopeInput, kAudioObjectPropertyElementMain };
        UInt32 streamSize = 0;
        if (AudioObjectGetPropertyDataSize(devices[i], &streams, 0, NULL, &streamSize) == noErr && streamSize > 0) [result addObject:@(devices[i])];
    }
    return result;
}
static AudioDeviceID DeviceWithUID(NSString *uid, bool output) {
    for (NSNumber *number in Devices(output)) {
        if ([DeviceString(number.unsignedIntValue, kAudioDevicePropertyDeviceUID) isEqualToString:uid]) return number.unsignedIntValue;
    }
    return kAudioObjectUnknown;
}
static NSDictionary *DeviceRow(NSString *uid, NSString *name, AudioDeviceID device, AudioDeviceID defaultDevice) {
    // C comparisons box as NSNumber integers. The Rust device contract requires a JSON boolean.
    return @{ @"id": [@"coreaudio:" stringByAppendingString:uid], @"name": name, @"is_default": device == defaultDevice ? @YES : @NO };
}
@implementation CoRubyOutputRoute {
    NSString *_uid;
    dispatch_queue_t _queue;
    AudioObjectPropertyListenerBlock _listener;
    AudioObjectPropertyAddress _properties[5];
    AudioObjectID _objects[5];
    UInt32 _expected[5];
    BOOL _watching[5];
}
- (instancetype)initWithUID:(NSString *)uid followDefault:(BOOL)followDefault
                      queue:(dispatch_queue_t)queue onLoss:(void (^)(void))onLoss {
    if (!(self = [super init])) return nil;
    _device = uid ? DeviceWithUID(uid, true) : kAudioObjectUnknown;
    if (_device == kAudioObjectUnknown) return nil;
    _uid = [uid copy];
    _queue = queue;
    __weak CoRubyOutputRoute *weakRoute = self;
    __block BOOL lost = NO;
    _listener = ^(UInt32 count, const AudioObjectPropertyAddress *addresses) {
        CoRubyOutputRoute *route = weakRoute;
        if (route && route->_listener && !lost && ![route connected]) { lost = YES; onLoss(); }
    };
    const AudioObjectPropertySelector selectors[] = {kAudioDevicePropertyDeviceIsAlive,
        kAudioDevicePropertyDataSource, kAudioDevicePropertyJackIsConnected,
        kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDevices};
    for (int i = 0; i < 5; i++) {
        if (i == 3 && !followDefault) continue;
        BOOL outputScope = i == 1 || i == 2;
        _properties[i] = (AudioObjectPropertyAddress){selectors[i],
            outputScope ? kAudioDevicePropertyScopeOutput : kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
        _objects[i] = i < 3 ? _device : kAudioObjectSystemObject;
        if (outputScope && !AudioObjectHasProperty(_device, &_properties[i])) continue;
        UInt32 size = sizeof(UInt32);
        // The system device-list listener also checks whether the saved device is still
        // alive, even when a driver disappears before sending its own last notification.
        if (i < 4 && AudioObjectGetPropertyData(_objects[i], &_properties[i], 0, NULL, &size, &_expected[i]) != noErr) {
            [self invalidate]; return nil;
        }
        if ((i == 0 && !_expected[i]) || (i == 3 && _expected[i] != _device) ||
            AudioObjectAddPropertyListenerBlock(_objects[i], &_properties[i], queue, _listener) != noErr) {
            [self invalidate]; return nil;
        }
        _watching[i] = YES;
    }
    if (![self connected]) { [self invalidate]; return nil; }
    return self;
}
- (BOOL)connected {
    if (!_listener || ![DeviceString(_device, kAudioDevicePropertyDeviceUID) isEqualToString:_uid]) return NO;
    for (int i = 0; i < 4; i++) if (_watching[i]) {
        UInt32 value = 0, size = sizeof(value);
        if (AudioObjectGetPropertyData(_objects[i], &_properties[i], 0, NULL, &size, &value) != noErr ||
            value != _expected[i]) return NO;
    }
    return YES;
}
// USB/Bluetooth devices can receive a new numeric AudioObjectID after reconnecting.
// Built-in headphone jacks can instead share one UID with the speakers. Require
// every original data-source and jack sensor to identify the same physical port.
- (BOOL)matchesPort:(CoRubyOutputRoute *)original {
    if (![_uid isEqualToString:original->_uid]) return NO;
    for (int i = 1; i <= 2; i++) {
        if (original->_watching[i] != _watching[i] ||
            (_watching[i] && original->_expected[i] != _expected[i])) return NO;
    }
    return YES;
}
- (void)invalidate {
    for (int i = 0; i < 5; i++) if (_watching[i]) {
        AudioObjectRemovePropertyListenerBlock(_objects[i], &_properties[i], _queue, _listener);
        _watching[i] = NO;
    }
    _listener = nil;
}
@end

char *copilot_audio_devices(bool output) {
    @autoreleasepool {
        AudioDeviceID defaultDevice = DefaultDevice(output);
        NSMutableArray *rows = [NSMutableArray array];
        for (NSNumber *number in Devices(output)) {
            AudioDeviceID device = number.unsignedIntValue;
            NSString *uid = DeviceString(device, kAudioDevicePropertyDeviceUID);
            if (!uid) continue;
            NSString *name = DeviceString(device, kAudioObjectPropertyName) ?: uid;
            [rows addObject:DeviceRow(uid, name, device, defaultDevice)];
        }
        NSData *json = [NSJSONSerialization dataWithJSONObject:rows options:0 error:nil];
        return strdup(json ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String : "[]");
    }
}
void copilot_audio_free(char *value) { free(value); }

@interface CopilotAudio : NSObject <SCStreamOutput, SCStreamDelegate>
@property (atomic, assign) BOOL active;
@property (strong) dispatch_queue_t queue;
@property (strong) dispatch_source_t monitor;
@property (strong) SCStream *stream;
@property AudioQueueRef microphone;
@property void *context;
@property SamplesFn samples;
@property ErrorFn error;
@property DiagnosticFn diagnostic;
@property IsolationFn isolation;
@property BOOL filteredStreamFailed;
@property (strong) CoRubyOutputRoute *outputRoute;
@property (strong) dispatch_source_t outputRetry;

@property (strong) NSMutableData *interleaved;
@end

@implementation CopilotAudio
- (void)fail:(NSString *)message {
    if (self.active) self.error(self.context, message.UTF8String);
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    // Serialize errors with data delivery. Late completions after stop see inactive.
    dispatch_async(self.queue, ^{
        if (!self.active) return;
        CaptureDiagnostic(self.diagnostic, self.context, StageStop, error);
        NSString *reason = SystemAudioFailure(@"System audio capture stopped", error);
        self.filteredStreamFailed = YES;
        if (self.isolation) self.isolation(self.context, 2, reason.UTF8String);
        [self fail:reason];
    });
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (!self.active || type != SCStreamOutputTypeAudio || !CMSampleBufferIsValid(sample) || !CMSampleBufferDataIsReady(sample)) return;
    const AudioStreamBasicDescription *format = CMAudioFormatDescriptionGetStreamBasicDescription(CMSampleBufferGetFormatDescription(sample));
    CMItemCount frames = CMSampleBufferGetNumSamples(sample);
    if (!format || frames <= 0) return;
    if (format->mFormatID != kAudioFormatLinearPCM || !(format->mFormatFlags & kAudioFormatFlagIsFloat)
        || (format->mFormatFlags & kAudioFormatFlagIsBigEndian) || format->mBitsPerChannel != 32
        || format->mChannelsPerFrame < 1 || format->mChannelsPerFrame > 2 || !isfinite(format->mSampleRate)
        || format->mSampleRate < 8000 || format->mSampleRate > 192000 || frames > format->mSampleRate) {
        [self fail:@"ScreenCaptureKit supplied an unsupported audio format."]; return;
    }
    // The requested stereo Float32 format needs at most two planar buffers.
    struct { AudioBufferList list; AudioBuffer second; } storage = {0};
    CMBlockBufferRef block = NULL;
    OSStatus result = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, NULL,
        &storage.list, sizeof(storage), kCFAllocatorDefault, kCFAllocatorDefault,
        kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, &block);
    if (result != noErr) {
        if (block) CFRelease(block);
        [self fail:Status(@"Could not read system audio", result)];
        return;
    }
    AudioBufferList *buffers = &storage.list;
    UInt32 channels = format->mChannelsPerFrame;
    BOOL planar = (format->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    BOOL valid = buffers->mNumberBuffers == (planar ? channels : 1);
    for (UInt32 i = 0; valid && i < buffers->mNumberBuffers; i++) {
        AudioBuffer buffer = buffers->mBuffers[i];
        UInt32 expectedChannels = planar ? 1 : channels;
        valid = buffer.mData && buffer.mNumberChannels == expectedChannels
            && buffer.mDataByteSize >= (size_t)frames * expectedChannels * sizeof(float);
    }
    if (valid && self.active) {
        if (planar && channels > 1) {
            self.interleaved.length = (size_t)frames * channels * sizeof(float);
            float *dest = self.interleaved.mutableBytes;
            for (CMItemCount frame = 0; frame < frames; frame++) {
                for (UInt32 channel = 0; channel < channels; channel++) {
                    dest[frame * channels + channel] = ((const float *)buffers->mBuffers[channel].mData)[frame];
                }
            }
            self.samples(self.context, false, dest, (size_t)frames * channels, (uint32_t)format->mSampleRate, (uint16_t)channels);
        } else {
            self.samples(self.context, false, buffers->mBuffers[0].mData, (size_t)frames * channels, (uint32_t)format->mSampleRate, (uint16_t)channels);
        }
    } else if (!valid) { [self fail:@"ScreenCaptureKit supplied an incomplete audio buffer."]; }
    if (block) CFRelease(block);
}
@end


// Poll on the callback queue: a device can disappear without producing another buffer.
// The weak capture avoids a timer/owner cycle; Stop drains this queue before disposal.
static BOOL MonitorMicrophone(CopilotAudio *owner, AudioDeviceID device) {
    dispatch_source_t monitor = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, owner.queue);
    if (!monitor) return NO;
    owner.monitor = monitor;
    __weak CopilotAudio *weakOwner = owner;
    __block BOOL reported = NO;
    __block unsigned stoppedTicks = 0;
    dispatch_source_set_timer(monitor, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), NSEC_PER_SEC / 2, NSEC_PER_MSEC * 100);
    dispatch_source_set_event_handler(monitor, ^{
        CopilotAudio *capture = weakOwner;
        if (!capture.active || reported) return;
        NSString *problem = nil;
        AudioObjectPropertyAddress property = { kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        UInt32 alive = 0, size = sizeof(alive);
        OSStatus status = AudioObjectGetPropertyData(device, &property, 0, NULL, &size, &alive);
        if (status != noErr || !alive) {
            problem = @"The selected microphone disconnected. Choose an available microphone in Live audio.";
        } else {
            OSStatus conversion = noErr;
            size = sizeof(conversion);
            if (AudioQueueGetProperty(capture.microphone, kAudioQueueProperty_ConverterError, &conversion, &size) == noErr && conversion != noErr) {
                problem = Status(@"Microphone conversion stopped", conversion);
            } else {
                UInt32 running = 0;
                size = sizeof(running);
                status = AudioQueueGetProperty(capture.microphone, kAudioQueueProperty_IsRunning, &running, &size);
                if (status != noErr) problem = Status(@"Could not check the microphone", status);
                else if (running) stoppedTicks = 0;
                // Allow delayed device startup, but never leave a stopped queue silent.
                else if (++stoppedTicks >= 6) problem = @"The microphone stopped capturing audio. Check the device or choose another microphone in Live audio.";
            }
        }
        if (problem) { reported = YES; [capture fail:problem]; }
    });
    dispatch_resume(monitor);
    return YES;
}
static void RetryOutput(CopilotAudio *owner, NSString *uid, BOOL followDefault);

static BOOL BindOutput(CopilotAudio *owner, NSString *uid, BOOL followDefault) {
    if (!owner.active || owner.filteredStreamFailed || !uid.length) return NO;
    __weak CopilotAudio *weakOwner = owner;
    CoRubyOutputRoute *candidate = [[CoRubyOutputRoute alloc] initWithUID:uid followDefault:followDefault queue:owner.queue onLoss:^{
        CopilotAudio *current = weakOwner;
        if (!current.active || current.filteredStreamFailed) return;
        current.isolation(current.context, 3, [@"coreaudio:" stringByAppendingString:uid].UTF8String);
        RetryOutput(current, uid, followDefault);
    }];
    if (!candidate) return NO;
    if (owner.outputRoute && ![candidate matchesPort:owner.outputRoute]) {
        [candidate invalidate];
        return NO;
    }
    [owner.outputRoute invalidate];
    owner.outputRoute = candidate;
    if (owner.outputRetry) {
        dispatch_source_cancel(owner.outputRetry);
        owner.outputRetry = nil;
    }
    owner.isolation(owner.context, 0, [@"coreaudio:" stringByAppendingString:uid].UTF8String);
    return YES;
}

// Keep the filtered ScreenCaptureKit stream running. Its lost Core Audio object
// may never issue another callback, so look up the pinned UID while disconnected.
static void RetryOutput(CopilotAudio *owner, NSString *uid, BOOL followDefault) {
    if (owner.outputRetry || !uid.length) return;
    dispatch_source_t retry = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, owner.queue);
    if (!retry) return;
    owner.outputRetry = retry;
    __weak CopilotAudio *weakOwner = owner;
    dispatch_source_set_timer(retry, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), NSEC_PER_SEC, NSEC_PER_MSEC * 50);
    dispatch_source_set_event_handler(retry, ^{
        CopilotAudio *current = weakOwner;
        if (current.outputRetry) BindOutput(current, uid, followDefault);
    });
    dispatch_resume(retry);
}

static void WatchOutput(CopilotAudio *owner, NSString *uid, BOOL followDefault) {
    if (owner.filteredStreamFailed || BindOutput(owner, uid, followDefault)) return;
    owner.isolation(owner.context, 1, "The selected output is unavailable for private playback.");
    RetryOutput(owner, uid, followDefault);
}

// This always runs on the Rust capture worker, never the stream callback queue or main.
static void Stop(CopilotAudio *owner) {
    owner.active = NO;
    if (owner.monitor) {
        dispatch_source_cancel(owner.monitor);
        owner.monitor = nil;
    }
    // A health check may already be reading the queue/device. Finish it before freeing
    // the AudioQueue; inactive late timer/data callbacks cannot access the native handle.
    dispatch_sync(owner.queue, ^{
        if (owner.outputRetry) { dispatch_source_cancel(owner.outputRetry); owner.outputRetry = nil; }
        [owner.outputRoute invalidate];
        owner.outputRoute = nil;
    });
    if (owner.microphone) {
        AudioQueueStop(owner.microphone, true);
        AudioQueueDispose(owner.microphone, true);
        owner.microphone = NULL;
    }
    SCStream *stream = owner.stream;
    if (stream) {
        dispatch_semaphore_t stopped = dispatch_semaphore_create(0);
        [stream stopCaptureWithCompletionHandler:^(NSError *error) { dispatch_semaphore_signal(stopped); }];
        dispatch_semaphore_wait(stopped, dispatch_time(DISPATCH_TIME_NOW, StopWait));
        [stream removeStreamOutput:owner type:SCStreamOutputTypeAudio error:nil];
        owner.stream = nil;
    }
    // Any late stream/delegate callbacks retain owner and check active before touching
    // Rust. Drain callbacks that passed the active check before freeing the Rust box.
    dispatch_sync(owner.queue, ^{});
}
static BOOL MicrophonePermission(char **failure) {
    AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    if (status == AVAuthorizationStatusAuthorized) return YES;
    if (status == AVAuthorizationStatusNotDetermined) {
        dispatch_semaphore_t ready = dispatch_semaphore_create(0);
        __block BOOL allowed = NO;
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) { allowed = granted; dispatch_semaphore_signal(ready); }];
        if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, StartWait)) != 0) {
            Failure(failure, @"Microphone permission is still pending. Approve it, then start the call again."); return NO;
        }
        if (allowed) return YES;
        status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    }
    if (status == AVAuthorizationStatusDenied)
        Failure(failure, @"macos_audio_permission:microphone Allow CoRuby to use the microphone in System Settings, then try again.");
    else if (status == AVAuthorizationStatusRestricted)
        Failure(failure, @"macos_audio_permission:microphone This Mac restricts microphone access. Check System Settings or contact your administrator.");
    else
        Failure(failure, @"macOS could not confirm microphone access. Try starting the call again.");
    return NO;
}
bool copilot_audio_request_microphone(char **failure) {
    @autoreleasepool { return MicrophonePermission(failure); }
}

static AudioStreamBasicDescription PCM(double rate) {
    AudioStreamBasicDescription format = {0};
    format.mSampleRate = rate;
    format.mFormatID = kAudioFormatLinearPCM;
    format.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
    format.mBytesPerPacket = sizeof(float);
    format.mFramesPerPacket = 1;
    format.mBytesPerFrame = sizeof(float);
    format.mChannelsPerFrame = 1;
    format.mBitsPerChannel = 32;
    return format;
}

static BOOL PrepareMicrophone(CopilotAudio *owner, const char *microphoneUID, AudioDeviceID *selected, char **failure) {
    if (!MicrophonePermission(failure)) return NO;
    NSString *uid = [NSString stringWithUTF8String:microphoneUID];
    AudioDeviceID device = DeviceWithUID(uid, false);
    if (device == kAudioObjectUnknown) { Failure(failure, @"The selected microphone is no longer connected. Choose an available microphone."); return NO; }
    AudioObjectPropertyAddress rateProperty = { kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    Float64 rate = 48000;
    UInt32 rateSize = sizeof(rate);
    AudioObjectGetPropertyData(device, &rateProperty, 0, NULL, &rateSize, &rate);
    if (!isfinite(rate) || rate < 8000 || rate > 192000) { Failure(failure, @"The microphone sample rate is not supported."); return NO; }
    AudioStreamBasicDescription format = PCM(rate);
    AudioQueueRef microphone = NULL;
    OSStatus status = AudioQueueNewInputWithDispatchQueue(&microphone, &format, 0, owner.queue,
        ^(AudioQueueRef queue, AudioQueueBufferRef buffer, const AudioTimeStamp *time, UInt32 packets, const AudioStreamPacketDescription *descriptions) {
            if (!owner.active) return;
            if (buffer->mAudioDataByteSize % sizeof(float) == 0) {
                owner.samples(owner.context, true, buffer->mAudioData, buffer->mAudioDataByteSize / sizeof(float), (uint32_t)rate, 1);
            }
            if (owner.active) {
                OSStatus enqueue = AudioQueueEnqueueBuffer(queue, buffer, 0, NULL);
                if (enqueue != noErr) [owner fail:Status(@"Microphone capture stopped", enqueue)];
            }
        });
    owner.microphone = microphone;
    if (status == noErr) {
        CFStringRef nativeUID = (__bridge CFStringRef)uid;
        status = AudioQueueSetProperty(microphone, kAudioQueueProperty_CurrentDevice, &nativeUID, sizeof(nativeUID));
    }
    for (int i = 0; status == noErr && i < 3; i++) {
        AudioQueueBufferRef buffer = NULL;
        // Twenty milliseconds per callback. AudioQueue converts the device to mono.
        status = AudioQueueAllocateBuffer(microphone, (UInt32)(rate / 50) * sizeof(float), &buffer);
        if (status == noErr) status = AudioQueueEnqueueBuffer(microphone, buffer, 0, NULL);
    }
    if (status != noErr) { Failure(failure, Status(@"Could not open the selected microphone", status)); return NO; }
    *selected = device;
    return YES;
}

static SCContentFilter *DefaultAudioFilter(CopilotAudio *owner, char **failure) {
    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
    __block SCShareableContent *content = nil;
    __block NSError *problem = nil;
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:NO completionHandler:^(SCShareableContent *value, NSError *err) {
        content = value; problem = err; dispatch_semaphore_signal(ready);
    }];
    if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, StartWait)) != 0) {
        CaptureDiagnostic(owner.diagnostic, owner.context, StageDiscovery, nil);
        Failure(failure, @"macOS is still checking system audio access. Finish any permission request, then try again."); return nil;
    }
    if (problem) {
        CaptureDiagnostic(owner.diagnostic, owner.context, StageDiscovery, problem);
        Failure(failure, SystemAudioFailure(@"Could not find a system audio source", problem)); return nil;
    }
    SCDisplay *display = content.displays.firstObject;
    for (SCDisplay *candidate in content.displays) if (candidate.displayID == CGMainDisplayID()) { display = candidate; break; }
    if (!display) {
        CaptureDiagnostic(owner.diagnostic, owner.context, StageDiscovery, nil);
        Failure(failure, @"No display is available for system audio capture.");
        return nil;
    }
    return [[SCContentFilter alloc] initWithDisplay:display excludingApplications:@[] exceptingWindows:@[]];
}
static BOOL StartSystemAudio(CopilotAudio *owner, bool *filterFailure, char **failure) {
    SCContentFilter *filter = DefaultAudioFilter(owner, failure);
    if (!filter) return NO;
    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
    __block NSError *problem = nil;
    SCStreamConfiguration *config = [SCStreamConfiguration new];
    config.capturesAudio = YES;
    // Live calls exclude CoRuby's native narrator and helper. The pre-call check captures its own tone.
    config.excludesCurrentProcessAudio = owner.isolation != NULL;
    config.sampleRate = 48000;
    config.channelCount = 2;
    // A stream with only SCStreamOutputTypeAudio uses the system defaults for all
    // video settings. Setting video dimensions or frame timing can require a screen output.
    owner.stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:owner];
    if (![owner.stream addStreamOutput:owner type:SCStreamOutputTypeAudio sampleHandlerQueue:owner.queue error:&problem]) {
        if (filterFailure) *filterFailure = owner.isolation != NULL;
        CaptureDiagnostic(owner.diagnostic, owner.context, StageOutput, problem);
        Failure(failure, SystemAudioFailure(@"Could not configure system audio capture", problem)); return NO;
    }
    SCStream *stream = owner.stream;
    [stream startCaptureWithCompletionHandler:^(NSError *err) {
        problem = err;
        if (!owner.active && !err) [stream stopCaptureWithCompletionHandler:^(NSError *ignored) {}];
        dispatch_semaphore_signal(ready);
    }];
    long startResult = dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, StartWait));
    if (startResult != 0) {
        // The completion may still write problem. Read it only after its signal.
        if (filterFailure) *filterFailure = owner.isolation != NULL;
        CaptureDiagnostic(owner.diagnostic, owner.context, StageStart, nil);
        Failure(failure, @"System audio capture timed out. Try starting the call again.");
        return NO;
    }
    if (problem) {
        if (filterFailure) *filterFailure = owner.isolation != NULL;
        CaptureDiagnostic(owner.diagnostic, owner.context, StageStart, problem);
        Failure(failure, SystemAudioFailure(@"Could not start system audio capture", problem));
        return NO;
    }
    return YES;
}

void *copilot_audio_start_filtered(const char *microphoneUID, bool systemAudio, const char *outputUID,
                          bool followDefault, void *context, SamplesFn samples, ErrorFn error,
                          DiagnosticFn diagnostic, IsolationFn isolation, bool *filterFailure, char **failure) {
    @autoreleasepool {
        if ((!microphoneUID && !systemAudio) || !context || !samples || !error) {
            Failure(failure, @"Invalid audio capture request."); return NULL;
        }
        CopilotAudio *owner = [CopilotAudio new];
        owner.context = context; owner.samples = samples; owner.error = error; owner.diagnostic = diagnostic;
        owner.isolation = isolation;
        owner.queue = dispatch_queue_create("com.copilot.audio.capture", DISPATCH_QUEUE_SERIAL);
        owner.interleaved = [NSMutableData data];
        owner.active = YES;
        AudioDeviceID device = kAudioObjectUnknown;
        if ((microphoneUID && !PrepareMicrophone(owner, microphoneUID, &device, failure))
            || (systemAudio && !StartSystemAudio(owner, filterFailure, failure))) {
            Stop(owner); return NULL;
        }
        if (owner.microphone) {
            OSStatus status = AudioQueueStart(owner.microphone, NULL);
            if (status != noErr) { Failure(failure, Status(@"Could not start the microphone", status)); Stop(owner); return NULL; }
            if (!MonitorMicrophone(owner, device)) {
                Failure(failure, @"Could not monitor the microphone. Start the call again."); Stop(owner); return NULL;
            }
        }
        if (isolation && systemAudio) {
            NSString *output = outputUID ? [NSString stringWithUTF8String:outputUID] : nil;
            dispatch_sync(owner.queue, ^{ WatchOutput(owner, output, followDefault); });
        }
        return (__bridge_retained void *)owner;
    }
}
void *copilot_audio_start_observed(const char *microphoneUID, bool systemAudio, void *context,
                          SamplesFn samples, ErrorFn error, DiagnosticFn diagnostic, char **failure) {
    return copilot_audio_start_filtered(microphoneUID, systemAudio, NULL, false, context, samples, error, diagnostic, NULL, NULL, failure);
}
void *copilot_audio_start(const char *microphoneUID, bool systemAudio, void *context, SamplesFn samples, ErrorFn error, char **failure) {
    return copilot_audio_start_observed(microphoneUID, systemAudio, context, samples, error, NULL, failure);
}
void copilot_audio_stop(void *handle) {
    if (!handle) return;
    @autoreleasepool { CopilotAudio *owner = (__bridge_transfer CopilotAudio *)handle; Stop(owner); }
}

bool copilot_audio_tone(const char *outputUID, const float *samples, size_t count, uint32_t rate, char **failure) {
    @autoreleasepool {
        if (!outputUID || !samples || !count || count > 1920000 || rate < 8000 || rate > 192000) { Failure(failure, @"Invalid test tone."); return false; }
        NSString *uid = [NSString stringWithUTF8String:outputUID];
        if (DeviceWithUID(uid, true) == kAudioObjectUnknown) { Failure(failure, @"The selected playback output is no longer connected."); return false; }
        AudioStreamBasicDescription format = PCM(rate);
        dispatch_queue_t queue = dispatch_queue_create("com.copilot.audio.tone", DISPATCH_QUEUE_SERIAL);
        dispatch_semaphore_t played = dispatch_semaphore_create(0);
        AudioQueueRef output = NULL;
        OSStatus status = AudioQueueNewOutputWithDispatchQueue(&output, &format, 0, queue,
            ^(AudioQueueRef audio, AudioQueueBufferRef buffer) { dispatch_semaphore_signal(played); });
        if (status == noErr) {
            CFStringRef nativeUID = (__bridge CFStringRef)uid;
            status = AudioQueueSetProperty(output, kAudioQueueProperty_CurrentDevice, &nativeUID, sizeof(nativeUID));
        }
        AudioQueueBufferRef buffer = NULL;
        if (status == noErr) status = AudioQueueAllocateBuffer(output, (UInt32)(count * sizeof(float)), &buffer);
        if (status == noErr) {
            memcpy(buffer->mAudioData, samples, count * sizeof(float));
            buffer->mAudioDataByteSize = (UInt32)(count * sizeof(float));
            status = AudioQueueEnqueueBuffer(output, buffer, 0, NULL);
        }
        if (status == noErr) status = AudioQueueStart(output, NULL);
        BOOL complete = NO;
        if (status == noErr) {
            int64_t duration = (int64_t)count * NSEC_PER_SEC / rate;
            dispatch_time_t earliestStop = dispatch_time(DISPATCH_TIME_NOW, duration + NSEC_PER_SEC / 4);
            complete = dispatch_semaphore_wait(played, dispatch_time(DISPATCH_TIME_NOW, duration + StopWait)) == 0;
            if (complete) {
                // A reusable buffer does not mean its audio has reached the device.
                // Keep playback alive for the entire tone plus hardware padding from
                // AudioQueueStart, even when the buffer is returned immediately.
                dispatch_semaphore_wait(dispatch_semaphore_create(0), earliestStop);
            }
        }
        if (output) { AudioQueueStop(output, true); AudioQueueDispose(output, true); }
        dispatch_sync(queue, ^{});
        if (status != noErr) Failure(failure, Status(@"Could not play the tone on the selected output", status));
        else if (!complete) Failure(failure, @"The selected playback output did not finish the test tone.");
        return status == noErr && complete;
    }
}
