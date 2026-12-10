// Exercise the real capture-route listener and reconnect timer without audio hardware.
#import <CoreAudio/CoreAudio.h>
#import <Foundation/Foundation.h>
#include <assert.h>

static __typeof__(AudioObjectGetPropertyData) RouteData;
static __typeof__(AudioObjectGetPropertyDataSize) RouteSize;
static __typeof__(AudioObjectHasProperty) RouteHas;
static __typeof__(AudioObjectAddPropertyListenerBlock) RouteListen;
static __typeof__(AudioObjectRemovePropertyListenerBlock) RouteUnlisten;
#define AudioObjectGetPropertyData RouteData
#define AudioObjectGetPropertyDataSize RouteSize
#define AudioObjectHasProperty RouteHas
#define AudioObjectAddPropertyListenerBlock RouteListen
#define AudioObjectRemovePropertyListenerBlock RouteUnlisten
#import "audio.m"

static AudioDeviceID buds = 40, speakers = 50, systemOutput = 40;
static UInt32 source = 10, jack = 1;
static NSMutableDictionary<NSNumber *, NSMutableArray *> *listeners;
static NSUInteger readyCount, lostCount;
static dispatch_semaphore_t recovered;

static OSStatus RouteSize(AudioObjectID object, const AudioObjectPropertyAddress *addr,
                          UInt32 qualifiers, const void *qualifier, UInt32 *size) {
    if (object == kAudioObjectSystemObject && addr->mSelector == kAudioHardwarePropertyDevices) {
        *size = sizeof(AudioDeviceID) * (buds ? 2 : 1); return noErr;
    }
    if (addr->mSelector == kAudioDevicePropertyStreams && (object == buds || object == speakers)) {
        *size = sizeof(AudioStreamID); return noErr;
    }
    return kAudioHardwareUnknownPropertyError;
}

static OSStatus RouteData(AudioObjectID object, const AudioObjectPropertyAddress *addr,
                          UInt32 qualifiers, const void *qualifier, UInt32 *size, void *out) {
    if (object == kAudioObjectSystemObject && addr->mSelector == kAudioHardwarePropertyDevices) {
        AudioDeviceID devices[] = {speakers, buds};
        UInt32 bytes = sizeof(AudioDeviceID) * (buds ? 2 : 1);
        assert(*size >= bytes); *size = bytes; memcpy(out, devices, bytes); return noErr;
    }
    if (object == kAudioObjectSystemObject && addr->mSelector == kAudioHardwarePropertyDefaultOutputDevice) {
        *(AudioDeviceID *)out = systemOutput; return noErr;
    }
    if (object != buds && object != speakers) return kAudioHardwareBadDeviceError;
    switch (addr->mSelector) {
        case kAudioDevicePropertyDeviceUID:
            *(CFStringRef *)out = CFRetain(object == buds ? CFSTR("buds") : CFSTR("speakers")); return noErr;
        case kAudioDevicePropertyDeviceIsAlive: *(UInt32 *)out = 1; return noErr;
        case kAudioDevicePropertyDataSource: *(UInt32 *)out = source; return noErr;
        case kAudioDevicePropertyJackIsConnected: *(UInt32 *)out = jack; return noErr;
        default: return kAudioHardwareUnknownPropertyError;
    }
}

static Boolean RouteHas(AudioObjectID object, const AudioObjectPropertyAddress *addr) {
    return object == buds || object == speakers;
}
static OSStatus RouteListen(AudioObjectID object, const AudioObjectPropertyAddress *addr,
                            dispatch_queue_t queue, AudioObjectPropertyListenerBlock block) {
    NSNumber *key = @(addr->mSelector);
    if (!listeners[key]) listeners[key] = [NSMutableArray new];
    [listeners[key] addObject:[block copy]];
    return noErr;
}
static OSStatus RouteUnlisten(AudioObjectID object, const AudioObjectPropertyAddress *addr,
                              dispatch_queue_t queue, AudioObjectPropertyListenerBlock block) {
    [listeners[@(addr->mSelector)] removeObjectIdenticalTo:block];
    return noErr;
}
static void DevicesChanged(void) {
    AudioObjectPropertyAddress change = { kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal,
                                          kAudioObjectPropertyElementMain };
    for (AudioObjectPropertyListenerBlock block in [listeners[@(change.mSelector)] copy]) block(1, &change);
}
static void RouteEvent(void *context, int event, const char *value) {
    assert(strcmp(value, "coreaudio:buds") == 0);
    if (event == 0) {
        if (++readyCount == 2) dispatch_semaphore_signal(recovered);
    } else { assert(event == 3); lostCount++; }
}

int main(void) {
    @autoreleasepool {
        listeners = [NSMutableDictionary new];
        recovered = dispatch_semaphore_create(0);
        CopilotAudio *owner = [CopilotAudio new];
        owner.active = YES;
        owner.queue = dispatch_queue_create("coruby.fixture.output", DISPATCH_QUEUE_SERIAL);
        owner.isolation = RouteEvent;
        dispatch_sync(owner.queue, ^{
            WatchOutput(owner, @"buds", YES);
            assert(readyCount == 1 && owner.outputRoute.device == 40);
            // The system gives the old numeric object ID to its fallback speaker.
            buds = 0; systemOutput = speakers = 40;
            DevicesChanged();
            assert(lostCount == 1 && owner.outputRetry && ![owner.outputRoute connected]);
            assert(!BindOutput(owner, @"buds", YES));
            buds = 70;
            assert(!BindOutput(owner, @"buds", YES)); // The default still points at the speaker.
            systemOutput = buds;
            source = 11;
            assert(!BindOutput(owner, @"buds", YES)); // Built-in speaker on the same UID.
            source = 10; jack = 0;
            assert(!BindOutput(owner, @"buds", YES)); // The original headphone jack is unplugged.
            jack = 1;
            assert(readyCount == 1);
        });
        // No event on the vanished object is needed for the same earbuds to recover.
        assert(!dispatch_semaphore_wait(recovered, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)));
        dispatch_sync(owner.queue, ^{
            assert(readyCount == 2 && lostCount == 1 && owner.outputRoute.device == 70 && !owner.outputRetry);
            owner.filteredStreamFailed = YES;
            assert(!BindOutput(owner, @"buds", YES));
        });
        Stop(owner);
        assert(!BindOutput(owner, @"buds", YES));
        for (NSArray *registered in listeners.allValues) assert(!registered.count);
        puts("Only the original Core Audio UID and physical port resume private playback.");
    }
    return 0;
}
