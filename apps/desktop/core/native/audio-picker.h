// Included by audio.m. All shared-picker operations and stream-filter changes run on main.
// The initial picker event has no stream identifier; permit only one owned presentation.
API_AVAILABLE(macos(14.0))
@interface CoRubyAudioPicker : NSObject <SCContentSharingPickerObserver>
@property (weak) CopilotAudio *owner;
@property (strong) dispatch_semaphore_t ready;
@property (strong) SCContentFilter *selection;
@property (copy) NSString *failure;
@property BOOL awaitingSelection;
@property BOOL wasActive;
@property (strong) SCContentSharingPickerConfiguration *previousConfiguration;
@property (strong) SCContentSharingPickerConfiguration *configuration;
@property (strong) SCStream *boundStream;
@property (strong) SCContentFilter *pendingUpdate;
@property BOOL updating;
@property BOOL streamStarted;
- (void)present;
- (void)startStream:(SCStream *)stream completion:(void (^)(NSError *))completion;
- (void)close;
@end

static CoRubyAudioPicker *currentAudioPicker API_AVAILABLE(macos(14.0));

@implementation CoRubyAudioPicker
- (instancetype)init {
    self = [super init];
    if (self) {
        _ready = dispatch_semaphore_create(0);
        _awaitingSelection = YES;
    }
    return self;
}

// The capture worker may time out at the same instant that macOS sends an event.
// Only one completion can publish a filter or signal this particular request.
- (void)finishWithFilter:(SCContentFilter *)filter failure:(NSString *)failure {
    @synchronized (self) {
        if (!self.awaitingSelection) return;
        self.selection = filter;
        self.failure = failure;
        self.awaitingSelection = NO;
        dispatch_semaphore_signal(self.ready);
    }
}

- (void)present {
    @synchronized (self) {
        if (!self.awaitingSelection || !self.owner.active) return;
        if (currentAudioPicker) {
            [self finishWithFilter:nil failure:@"Another audio source picker is already in use."];
            return;
        }
        currentAudioPicker = self;
        SCContentSharingPicker *picker = SCContentSharingPicker.sharedPicker;
        self.wasActive = picker.active;
        self.previousConfiguration = picker.defaultConfiguration;
        self.configuration = [SCContentSharingPickerConfiguration new];
        self.configuration.allowedPickerModes = SCContentSharingPickerModeSingleDisplay;
        self.configuration.allowsChangingSelectedContent = YES;
        picker.defaultConfiguration = self.configuration;
        [picker addObserver:self];
        picker.active = YES;
        [picker presentPickerUsingContentStyle:SCShareableContentStyleDisplay];
    }
}

- (void)applyPendingUpdate {
    SCStream *stream = self.boundStream;
    if (!self.pendingUpdate || self.updating || !self.streamStarted || !stream || currentAudioPicker != self || !self.owner.active) return;
    SCContentFilter *filter = self.pendingUpdate;
    self.pendingUpdate = nil;
    self.updating = YES;
    [stream updateContentFilter:filter completionHandler:^(NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (currentAudioPicker != self || self.boundStream != stream || !self.owner.active) return;
            self.updating = NO;
            if (error) {
                CopilotAudio *owner = self.owner;
                if (owner) dispatch_async(owner.queue, ^{ [owner fail:SystemAudioFailure(@"Could not change the system audio source", error, YES)]; });
            }
            [self applyPendingUpdate];
        });
    }];
}

- (void)startStream:(SCStream *)stream completion:(void (^)(NSError *))completion {
    if (currentAudioPicker != self || !self.owner.active) {
        completion([NSError errorWithDomain:NSCocoaErrorDomain code:NSUserCancelledError userInfo:nil]);
        return;
    }
    // The returned filter scopes the stream. Configure its picker controls before
    // startup so macOS can address a source-change event to this exact stream.
    self.boundStream = stream;
    [SCContentSharingPicker.sharedPicker setConfiguration:self.configuration forStream:stream];
    [stream startCaptureWithCompletionHandler:^(NSError *error) {
        if (!error) dispatch_async(dispatch_get_main_queue(), ^{
            if (currentAudioPicker != self || self.boundStream != stream || !self.owner.active) return;
            self.streamStarted = YES;
            [self applyPendingUpdate];
        });
        completion(error);
    }];
}

- (void)contentSharingPicker:(SCContentSharingPicker *)picker didUpdateWithFilter:(SCContentFilter *)filter forStream:(SCStream *)stream {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (currentAudioPicker != self || !self.owner.active) return;
        if (!stream) {
            [self finishWithFilter:filter failure:filter ? nil : @"macOS did not return an audio source."];
        } else if (stream == self.owner.stream) {
            self.pendingUpdate = filter;
            [self applyPendingUpdate];
        }
    });
}

- (void)contentSharingPicker:(SCContentSharingPicker *)picker didCancelForStream:(SCStream *)stream {
    // Canceling a change from the menu bar keeps the existing recording intact.
    if (stream) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (currentAudioPicker == self)
            [self finishWithFilter:nil failure:@"macos_audio_picker:cancelled Audio source selection canceled."];
    });
}

- (void)contentSharingPickerStartDidFailWithError:(NSError *)error {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (currentAudioPicker == self)
            [self finishWithFilter:nil failure:PickerCaptureFailure(@"Could not open the audio source picker", error)];
    });
}

- (void)close {
    if (currentAudioPicker != self) return;
    SCContentSharingPicker *picker = SCContentSharingPicker.sharedPicker;
    [picker removeObserver:self];
    if (self.boundStream) [picker setConfiguration:nil forStream:self.boundStream];
    picker.defaultConfiguration = self.previousConfiguration;
    picker.active = self.wasActive;
    currentAudioPicker = nil;
    self.pendingUpdate = nil;
    self.boundStream = nil;
}
@end

API_AVAILABLE(macos(14.0))
static SCContentFilter *ChooseAudioFilter(CopilotAudio *owner, char **failure) {
    if ([NSThread isMainThread]) {
        Failure(failure, @"The audio source picker needs a capture worker.");
        return nil;
    }
    CoRubyAudioPicker *request = [CoRubyAudioPicker new];
    request.owner = owner;
    owner.picker = request;
    dispatch_async(dispatch_get_main_queue(), ^{ [request present]; });
    if (dispatch_semaphore_wait(request.ready, dispatch_time(DISPATCH_TIME_NOW, 120 * NSEC_PER_SEC))) {
        [request finishWithFilter:nil failure:@"Audio source selection timed out. Choose a source again."];
    }
    @synchronized (request) {
        if (!request.selection) Failure(failure, request.failure);
        return request.selection;
    }
}

API_AVAILABLE(macos(14.0))
static void CloseAudioPicker(CopilotAudio *owner) {
    CoRubyAudioPicker *request = owner.picker;
    owner.picker = nil;
    if (!request) return;
    // A caller on main may be waiting for its capture worker to stop on quit.
    // Queue teardown ahead of a subsequent presentation without waiting on main.
    if ([NSThread isMainThread]) [request close];
    else dispatch_async(dispatch_get_main_queue(), ^{ [request close]; });
}
