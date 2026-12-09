#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>

// Fixed physical route observed on the owner's serial queue. Drivers with a built-in
// headphone jack may keep the same device UID and change the data source on unplug.
@interface CoRubyOutputRoute : NSObject
@property (readonly) AudioDeviceID device;
- (instancetype)initWithUID:(NSString *)uid followDefault:(BOOL)followDefault
                      queue:(dispatch_queue_t)queue onLoss:(void (^)(void))onLoss;
- (BOOL)connected;
- (void)invalidate;
@end
