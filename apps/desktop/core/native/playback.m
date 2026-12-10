// Both live audio sources are rendered by this process on a concrete Core Audio device.
// WebKit and the speech service supply PCM only. Neither opens an audible output.
#import <AVFoundation/AVFoundation.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/CoreAudio.h>
#import "output_route.h"
#include <math.h>
#include <stdbool.h>
#include <string.h>

static NSString *const Disconnected = @"The selected output disconnected or changed. Choose a connected output in Live audio.";

// All player state and AVAudioEngine calls run on this serial queue. Core Audio,
// synthesis and playback completion callbacks can arrive on different threads.
@interface CoRubyPlayer : NSObject
@property (strong) dispatch_queue_t queue;
@property (strong) AVAudioEngine *engine;
@property (strong) AVAudioPlayerNode *node;
@property (strong) AVAudioUnitTimePitch *tempo;
@property (strong) AVAudioFormat *format;
@property (strong) CoRubyOutputRoute *route;
@property (strong) id configObserver;
@property uint64_t queuedFrames;
@property uint64_t completedFrames;
@property BOOL eof;
@property BOOL closed;
@property BOOL paused;
@property (copy) NSString *error;
@end

@implementation CoRubyPlayer
- (instancetype)initWithUID:(NSString *)uid {
    if ((self = [super init])) {
        _queue = dispatch_queue_create("com.coruby.live.playback", DISPATCH_QUEUE_SERIAL);
        __weak CoRubyPlayer *weak = self;
        dispatch_sync(_queue, ^{
            self.route = [[CoRubyOutputRoute alloc] initWithUID:uid followDefault:NO queue:self.queue onLoss:^{
                [weak fail:Disconnected];
            }];
            if (!self.route) self.error = Disconnected;
        });
    }
    return self;
}
- (void)close {
    if (self.closed) return;
    self.closed = YES;
    [self.route invalidate];
    if (self.configObserver) {
        [NSNotificationCenter.defaultCenter removeObserver:self.configObserver];
        self.configObserver = nil;
    }
    if (self.node.engine) [self.node stop];
    if (self.engine.running) [self.engine stop];
}
- (void)fail:(NSString *)reason {
    if (!self.closed) {
        self.error = reason;
        [self close];
    }
}
- (void)openAtRate:(double)rate {
    if (self.error || self.closed || self.engine) return;
    if (![self.route connected]) { [self fail:Disconnected]; return; }
    self.engine = [AVAudioEngine new];
    self.node = [AVAudioPlayerNode new];
    self.format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:rate channels:1];
    __weak CoRubyPlayer *weak = self;
    @try {
        AUAudioUnit *output = self.engine.outputNode.AUAudioUnit;
        NSError *error = nil;
        if (!self.format || ![output setDeviceID:self.route.device error:&error] || output.deviceID != self.route.device) {
            [self fail:error.localizedDescription ?: Disconnected]; return;
        }
        [self.engine attachNode:self.node];
        if (self.tempo) {
            [self.engine attachNode:self.tempo];
            [self.engine connect:self.node to:self.tempo format:self.format];
            [self.engine connect:self.tempo to:self.engine.mainMixerNode format:self.format];
        } else {
            [self.engine connect:self.node to:self.engine.mainMixerNode format:self.format];
        }
        if (![self.engine startAndReturnError:&error] || output.deviceID != self.route.device || ![self.route connected]) {
            [self fail:error.localizedDescription ?: Disconnected]; return;
        }
        self.configObserver = [NSNotificationCenter.defaultCenter
            addObserverForName:AVAudioEngineConfigurationChangeNotification object:self.engine queue:nil
            usingBlock:^(NSNotification *note) {
                CoRubyPlayer *player = weak;
                // Apple's configuration callback runs on an internal engine queue.
                // Tear down on our own queue without restarting on a fallback device.
                if (player) dispatch_async(player.queue, ^{ [player fail:Disconnected]; });
            }];
        if (!self.paused) [self.node play];
    } @catch (NSException *e) { [self fail:e.reason ?: Disconnected]; }
}
- (void)applyRate:(float)rate paused:(BOOL)paused {
    if (self.closed) return;
    if (self.tempo.rate != rate) self.tempo.rate = rate;
    if (self.paused == paused) return;
    self.paused = paused;
    if (!self.engine.running) return;
    @try {
        if (paused) [self.node pause];
        else [self.node play];
    } @catch (NSException *e) { [self fail:e.reason ?: Disconnected]; }
}
- (void)schedule:(AVAudioPCMBuffer *)buffer {
    if (self.error || self.closed) return;
    if (!self.engine.running || self.engine.outputNode.AUAudioUnit.deviceID != self.route.device) {
        [self fail:Disconnected]; return;
    }
    uint32_t frames = buffer.frameLength;
    self.queuedFrames += frames;
    __weak CoRubyPlayer *weak = self;
    @try {
        [self.node scheduleBuffer:buffer completionCallbackType:AVAudioPlayerNodeCompletionDataPlayedBack
            completionHandler:^(AVAudioPlayerNodeCompletionCallbackType type) {
                CoRubyPlayer *player = weak;
                if (player) dispatch_async(player.queue, ^{
                    player.queuedFrames -= frames;
                    player.completedFrames += frames;
                });
            }];
    } @catch (NSException *e) { [self fail:e.reason ?: @"The selected output could not play audio."]; }
}
- (void)acceptSpeech:(AVAudioBuffer *)raw {
    if (self.closed || self.error) return;
    if (![raw isKindOfClass:[AVAudioPCMBuffer class]]) {
        [self fail:@"The device voice supplied an unsupported audio format."]; return;
    }
    AVAudioPCMBuffer *source = (AVAudioPCMBuffer *)raw;
    if (source.frameLength == 0) { self.eof = YES; return; }
    double rate = source.format.sampleRate;
    unsigned channels = source.format.channelCount;
    if (!isfinite(rate) || rate < 8000 || rate > 192000 || channels < 1 || channels > 8) {
        [self fail:@"The device voice supplied an unsupported audio format."]; return;
    }
    [self openAtRate:rate];
    if (self.error) return;
    if (rate != self.format.sampleRate || (self.queuedFrames + source.frameLength) * sizeof(float) > 128 * 1024 * 1024) {
        [self fail:@"The device voice exceeded the supported audio buffer."]; return;
    }
    AVAudioPCMBuffer *mono = [[AVAudioPCMBuffer alloc] initWithPCMFormat:self.format frameCapacity:source.frameLength];
    if (!mono) { [self fail:@"Could not allocate speech audio."]; return; }
    mono.frameLength = source.frameLength;
    float *dest = mono.floatChannelData[0];
    float *const *floats = source.floatChannelData;
    int16_t *const *shorts = source.int16ChannelData;
    int32_t *const *ints = source.int32ChannelData;
    if (!floats && !shorts && !ints) { [self fail:@"The device voice supplied an unsupported sample type."]; return; }
    NSUInteger stride = source.stride;
    for (unsigned i = 0; i < source.frameLength; ++i) {
        float sum = 0;
        for (unsigned channel = 0; channel < channels; ++channel) {
            NSUInteger n = i * stride;
            if (floats) sum += floats[channel][n];
            else if (shorts) sum += shorts[channel][n] / 32768.0f;
            else sum += ints[channel][n] / 2147483648.0f;
        }
        dest[i] = sum / channels;
    }
    [self schedule:mono];
}
- (void)acceptPCM:(const int16_t *)pcm count:(uint32_t)count {
    AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:self.format frameCapacity:count];
    if (!buffer) { [self fail:@"Could not allocate playback audio."]; return; }
    buffer.frameLength = count;
    float *dest = buffer.floatChannelData[0];
    for (uint32_t n = 0; n < count; ++n) dest[n] = pcm[n] / 32768.0f;
    [self schedule:buffer];
}
@end

char *coruby_playback_voices(void) {
    @autoreleasepool {
        NSMutableArray *voices = [NSMutableArray array];
        for (AVSpeechSynthesisVoice *v in AVSpeechSynthesisVoice.speechVoices) {
            NSMutableDictionary *entry = [@{@"id":v.identifier, @"name":v.name, @"language":v.language, @"source":@"device"} mutableCopy];
            if (v.gender == AVSpeechSynthesisVoiceGenderMale) entry[@"gender"] = @"male";
            else if (v.gender == AVSpeechSynthesisVoiceGenderFemale) entry[@"gender"] = @"female";
            [voices addObject:entry];
        }
        NSData *data = [NSJSONSerialization dataWithJSONObject:voices options:0 error:nil];
        return data ? strdup([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding].UTF8String) : NULL;
    }
}

// Only the blocking worker borrows Rust controls or provider PCM. Late speech
// callbacks retain a closed Objective-C player, never a pointer into a finished call.
typedef bool (*ControlFn)(const void *, bool *, float *);
static CoRubyPlayer *readingPlayer(const char *uid) {
    CoRubyPlayer *player = [[CoRubyPlayer alloc] initWithUID:[NSString stringWithUTF8String:uid]];
    dispatch_sync(player.queue, ^{
        player.tempo = [AVAudioUnitTimePitch new];
        player.paused = YES;
    });
    return player;
}

static char *runReading(CoRubyPlayer *player, ControlFn control, const void *context, void (^refill)(void)) {
    __block NSString *failure = nil;
    __block BOOL finished = NO;
    __block uint64_t previous = UINT64_MAX;
    __block uint64_t previouslyCompleted = 0;
    __block double bufferedDuration = 0;
    CFAbsoluteTime lastProgress = CFAbsoluteTimeGetCurrent();
    bool paused;
    float rate;
    while (control(context, &paused, &rate)) {
        __block BOOL progress = NO;
        dispatch_sync(player.queue, ^{
            [player applyRate:rate paused:paused];
            if (refill && !player.closed && !paused) refill();
            failure = player.error;
            finished = player.eof && player.queuedFrames == 0;
            // Refilling a fixed-size queue can leave its depth unchanged at every poll.
            progress = previous != player.queuedFrames || previouslyCompleted != player.completedFrames;
            previous = player.queuedFrames;
            previouslyCompleted = player.completedFrames;
            bufferedDuration = player.format ? player.queuedFrames / player.format.sampleRate / rate : 0;
        });
        if (failure || finished) break;
        CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
        if (paused || progress) lastProgress = now;
        if (now - lastProgress > 30 + bufferedDuration) { failure = @"The device voice or playback output stopped responding."; break; }
        [NSThread sleepForTimeInterval:0.008];
    }
    dispatch_sync(player.queue, ^{ [player close]; });
    return failure ? strdup(failure.UTF8String) : NULL;
}

char *coruby_playback_speak(const char *uid, const char *text, const char *voice, ControlFn control, const void *context) {
    @autoreleasepool {
        CoRubyPlayer *player = readingPlayer(uid);
        __block NSString *failure = nil;
        dispatch_sync(player.queue, ^{ failure = player.error; });
        if (failure) return strdup(failure.UTF8String);
        AVSpeechSynthesisVoice *selected = *voice ? [AVSpeechSynthesisVoice voiceWithIdentifier:[NSString stringWithUTF8String:voice]] : nil;
        if (*voice && !selected) {
            dispatch_sync(player.queue, ^{ [player close]; });
            return strdup("The selected voice is no longer installed.");
        }
        AVSpeechUtterance *utterance = [AVSpeechUtterance speechUtteranceWithString:[NSString stringWithUTF8String:text]];
        if (selected) utterance.voice = selected;
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate;
        AVSpeechSynthesizer *synth = [AVSpeechSynthesizer new];
        dispatch_async(dispatch_get_main_queue(), ^{
            [synth writeUtterance:utterance toBufferCallback:^(AVAudioBuffer *buffer) {
                // Copy borrowed synthesis samples before returning the buffer.
                dispatch_sync(player.queue, ^{ [player acceptSpeech:buffer]; });
            }];
        });
        char *result = runReading(player, control, context, nil);
        dispatch_async(dispatch_get_main_queue(), ^{ [synth stopSpeakingAtBoundary:AVSpeechBoundaryImmediate]; });
        return result;
    }
}

char *coruby_playback_pcm(const char *uid, const int16_t *pcm, size_t count, uint32_t sampleRate,
                          ControlFn control, const void *context) {
    @autoreleasepool {
        CoRubyPlayer *player = readingPlayer(uid);
        dispatch_sync(player.queue, ^{ [player openAtRate:sampleRate]; });
        __block size_t position = 0;
        return runReading(player, control, context, ^{
            if (player.queuedFrames < sampleRate / 4 && position < count) {
                uint32_t frames = (uint32_t)MIN(count - position, sampleRate / 4);
                [player acceptPCM:pcm + position count:frames];
                position += frames;
            }
            player.eof = position == count;
        });
    }
}

void *coruby_helper_open(const char *uid, char **failure) {
    @autoreleasepool {
        CoRubyPlayer *player = [[CoRubyPlayer alloc] initWithUID:[NSString stringWithUTF8String:uid]];
        __block NSString *reason;
        dispatch_sync(player.queue, ^{ [player openAtRate:24000]; reason = player.error; });
        if (reason) { *failure = strdup(reason.UTF8String); return NULL; }
        return (__bridge_retained void *)player;
    }
}
char *coruby_helper_push(void *handle, const int16_t *pcm, size_t count) {
    @autoreleasepool {
        CoRubyPlayer *player = (__bridge CoRubyPlayer *)handle;
        __block NSString *failure = nil;
        dispatch_sync(player.queue, ^{
            if (!player.error && !player.closed && count && player.queuedFrames < 24000) {
                [player acceptPCM:pcm count:(uint32_t)count];
            }
            failure = player.error;
        });
        return failure ? strdup(failure.UTF8String) : NULL;
    }
}
void coruby_helper_close(void *handle) {
    @autoreleasepool {
        CoRubyPlayer *player = (__bridge_transfer CoRubyPlayer *)handle;
        dispatch_sync(player.queue, ^{ [player close]; });
    }
}
