#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <Intents/Intents.h>
#import <UserNotifications/UserNotifications.h>

typedef void (*FridayNotifLogCallback)(const char *message);
typedef void (*FridayNotifClickCallback)(const char *url);

static FridayNotifLogCallback gLogCallback = NULL;
static FridayNotifClickCallback gClickCallback = NULL;

static void friday_log(NSString *message) {
    if (gLogCallback != NULL && message != nil) {
        const char *utf8 = [message UTF8String];
        if (utf8 != NULL) {
            gLogCallback(utf8);
        }
    }
}

static BOOL friday_has_app_bundle(void) {
    NSBundle *bundle = [NSBundle mainBundle];
    if (bundle == nil) {
        return NO;
    }
    NSString *bundleId = bundle.bundleIdentifier;
    NSString *ext = bundle.bundleURL.pathExtension.lowercaseString;
    return (bundleId != nil && bundleId.length > 0 && [ext isEqualToString:@"app"]);
}

static NSString *friday_auth_status_name(UNAuthorizationStatus status) {
    switch (status) {
        case UNAuthorizationStatusNotDetermined:
            return @"NotDetermined";
        case UNAuthorizationStatusDenied:
            return @"Denied";
        case UNAuthorizationStatusAuthorized:
            return @"Authorized";
        case UNAuthorizationStatusProvisional:
            return @"Provisional";
        default:
            return [NSString stringWithFormat:@"Unknown(%ld)", (long)status];
    }
}

static NSString *friday_alert_style_name(UNAlertStyle style) {
    switch (style) {
        case UNAlertStyleNone:
            return @"None";
        case UNAlertStyleBanner:
            return @"Banner";
        case UNAlertStyleAlert:
            return @"Alert";
        default:
            return [NSString stringWithFormat:@"Unknown(%ld)", (long)style];
    }
}

@interface FridayNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation FridayNotificationDelegate

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    (void)center;
    (void)notification;
    if (@available(macOS 11.0, *)) {
        completionHandler(UNNotificationPresentationOptionBanner
                          | UNNotificationPresentationOptionList
                          | UNNotificationPresentationOptionSound);
    } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        completionHandler(UNNotificationPresentationOptionAlert
                          | UNNotificationPresentationOptionSound);
#pragma clang diagnostic pop
    }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    (void)center;
    NSString *actionId = response.actionIdentifier ?: @"";
    NSDictionary *userInfo = response.notification.request.content.userInfo;
    NSString *url = nil;
    if ([userInfo isKindOfClass:[NSDictionary class]]) {
        id raw = userInfo[@"url"];
        if ([raw isKindOfClass:[NSString class]]) {
            url = (NSString *)raw;
        }
    }

    friday_log([NSString stringWithFormat:
                @"UNUserNotificationCenter click response: action=%@ id=%@ url=%@",
                actionId,
                response.notification.request.identifier ?: @"",
                url.length > 0 ? url : @"(none)"]);

    if (url.length > 0 && ![actionId isEqualToString:UNNotificationDismissActionIdentifier]) {
        if (gClickCallback != NULL) {
            const char *utf8 = [url UTF8String];
            if (utf8 != NULL) {
                gClickCallback(utf8);
            }
        } else {
            NSURL *nsUrl = [NSURL URLWithString:url];
            if (nsUrl != nil) {
                [[NSWorkspace sharedWorkspace] openURL:nsUrl];
            }
        }
    }

    completionHandler();
}

@end

static FridayNotificationDelegate *gNotificationDelegate = nil;

static void friday_log_current_settings(UNUserNotificationCenter *center, NSString *phase) {
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings * _Nonnull settings) {
        friday_log([NSString stringWithFormat:
                    @"UNUserNotificationCenter settings (%@): auth=%@ alertStyle=%@ sound=%ld badge=%ld",
                    phase,
                    friday_auth_status_name(settings.authorizationStatus),
                    friday_alert_style_name(settings.alertStyle),
                    (long)settings.soundSetting,
                    (long)settings.badgeSetting]);
    }];
}

/// Initializes UNUserNotificationCenter delegate and requests Alert+Sound+Badge authorization.
/// Returns:
///   1 = initialized inside .app bundle
///   0 = skipped safely (not running inside a .app bundle, e.g. cargo test)
///  -1 = caught Objective-C exception
int friday_mac_notifications_init(FridayNotifLogCallback log_cb, FridayNotifClickCallback click_cb) {
    gLogCallback = log_cb;
    gClickCallback = click_cb;

    @autoreleasepool {
        if (!friday_has_app_bundle()) {
            friday_log(@"UNUserNotificationCenter skipped: process is not running inside a macOS .app bundle");
            return 0;
        }

        @try {
            NSString *bundleId = [NSBundle mainBundle].bundleIdentifier ?: @"(nil)";
            UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
            if (gNotificationDelegate == nil) {
                gNotificationDelegate = [[FridayNotificationDelegate alloc] init];
            }
            center.delegate = gNotificationDelegate;

            friday_log([NSString stringWithFormat:
                        @"UNUserNotificationCenter delegate registered (bundleId=%@)", bundleId]);
            friday_log_current_settings(center, @"before-request");

            UNAuthorizationOptions opts = UNAuthorizationOptionAlert
                                        | UNAuthorizationOptionSound
                                        | UNAuthorizationOptionBadge;
            [center requestAuthorizationWithOptions:opts
                                  completionHandler:^(BOOL granted, NSError * _Nullable error) {
                if (error != nil) {
                    friday_log([NSString stringWithFormat:
                                @"UNUserNotificationCenter requestAuthorization error: domain=%@ code=%ld desc=%@",
                                error.domain, (long)error.code, error.localizedDescription]);
                } else {
                    friday_log([NSString stringWithFormat:
                                @"UNUserNotificationCenter requestAuthorization completed: granted=%@ bundleId=%@",
                                granted ? @"YES" : @"NO", bundleId]);
                }
                friday_log_current_settings(center, @"after-request");
            }];
            return 1;
        } @catch (NSException *ex) {
            friday_log([NSString stringWithFormat:
                        @"UNUserNotificationCenter init exception: %@ (%@)", ex.name, ex.reason]);
            return -1;
        }
    }
}

/// Upscales a pixel-art Pokemon sprite PNG (e.g. 37x37..96x96) onto a crisp 224x224 dark-backed canvas
/// using CoreGraphics nearest-neighbor interpolation (kCGInterpolationNone). Thread-safe.
static NSData *friday_render_crisp_avatar_png(NSString *sourcePath) {
    if (sourcePath == nil || sourcePath.length == 0) {
        return nil;
    }
    NSData *rawData = [NSData dataWithContentsOfFile:sourcePath];
    if (rawData == nil || rawData.length < 24) {
        return nil;
    }

    CGImageSourceRef imgSrc = CGImageSourceCreateWithData((__bridge CFDataRef)rawData, NULL);
    if (imgSrc == NULL) {
        return nil;
    }
    CGImageRef srcImage = CGImageSourceCreateImageAtIndex(imgSrc, 0, NULL);
    CFRelease(imgSrc);
    if (srcImage == NULL) {
        return nil;
    }

    size_t srcW = CGImageGetWidth(srcImage);
    size_t srcH = CGImageGetHeight(srcImage);
    if (srcW == 0 || srcH == 0) {
        CGImageRelease(srcImage);
        return nil;
    }

    const size_t canvasSize = 224;
    const double maxSpriteExtent = 192.0;
    double maxDim = (double)(srcW > srcH ? srcW : srcH);
    double drawW = 0.0;
    double drawH = 0.0;
    if (maxDim <= maxSpriteExtent) {
        double intScale = floor(maxSpriteExtent / maxDim);
        if (intScale < 1.0) {
            intScale = 1.0;
        }
        drawW = (double)srcW * intScale;
        drawH = (double)srcH * intScale;
    } else {
        double scale = maxSpriteExtent / maxDim;
        drawW = floor((double)srcW * scale);
        drawH = floor((double)srcH * scale);
    }
    double drawX = floor(((double)canvasSize - drawW) * 0.5);
    double drawY = floor(((double)canvasSize - drawH) * 0.5);

    CGColorSpaceRef colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    if (colorSpace == NULL) {
        colorSpace = CGColorSpaceCreateDeviceRGB();
    }
    if (colorSpace == NULL) {
        CGImageRelease(srcImage);
        return nil;
    }

    CGBitmapInfo bitmapInfo = (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big;
    CGContextRef ctx = CGBitmapContextCreate(
        NULL,
        canvasSize,
        canvasSize,
        8,
        canvasSize * 4,
        colorSpace,
        bitmapInfo
    );
    CGColorSpaceRelease(colorSpace);
    if (ctx == NULL) {
        CGImageRelease(srcImage);
        return nil;
    }

    // Dark matte slate background + subtle inner border so both circular (Communication Notification)
    // and rounded-square (UNNotificationAttachment) crops render cleanly.
    CGContextSetRGBFillColor(ctx, 27.0 / 255.0, 31.0 / 255.0, 42.0 / 255.0, 1.0);
    CGContextFillRect(ctx, CGRectMake(0.0, 0.0, (CGFloat)canvasSize, (CGFloat)canvasSize));

    CGContextSetRGBStrokeColor(ctx, 1.0, 1.0, 1.0, 0.12);
    CGContextSetLineWidth(ctx, 2.0);
    CGContextStrokeRect(ctx, CGRectMake(1.0, 1.0, (CGFloat)canvasSize - 2.0, (CGFloat)canvasSize - 2.0));

    CGContextSetShouldAntialias(ctx, false);
    CGContextSetInterpolationQuality(ctx, kCGInterpolationNone);
    CGContextDrawImage(
        ctx,
        CGRectMake((CGFloat)drawX, (CGFloat)drawY, (CGFloat)drawW, (CGFloat)drawH),
        srcImage
    );
    CGImageRelease(srcImage);

    CGImageRef outImage = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    if (outImage == NULL) {
        return nil;
    }

    NSMutableData *outPng = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData(
        (__bridge CFMutableDataRef)outPng,
        CFSTR("public.png"),
        1,
        NULL
    );
    if (dest == NULL) {
        CGImageRelease(outImage);
        return nil;
    }
    CGImageDestinationAddImage(dest, outImage, NULL);
    BOOL finalized = CGImageDestinationFinalize(dest);
    CFRelease(dest);
    CGImageRelease(outImage);

    if (!finalized || outPng.length < 24) {
        return nil;
    }
    return [outPng copy];
}

/// Writes upscaled PNG data to a unique temporary file under NSTemporaryDirectory() and creates
/// a UNNotificationAttachment (never passes original cache/bundle files directly because the OS moves them).
static UNNotificationAttachment *friday_create_temp_png_attachment(NSData *pngData, NSError **outError) {
    if (pngData == nil || pngData.length < 24) {
        return nil;
    }
    NSString *tmpName = [NSString stringWithFormat:@"friday-notif-avatar-%@.png", [[NSUUID UUID] UUIDString]];
    NSString *tmpPath = [NSTemporaryDirectory() stringByAppendingPathComponent:tmpName];
    NSError *writeErr = nil;
    if (![pngData writeToFile:tmpPath options:NSDataWritingAtomic error:&writeErr]) {
        if (outError != NULL) {
            *outError = writeErr;
        }
        return nil;
    }
    NSURL *tmpUrl = [NSURL fileURLWithPath:tmpPath];
    NSError *attachErr = nil;
    UNNotificationAttachment *attachment = [UNNotificationAttachment attachmentWithIdentifier:@"pokemon-avatar"
                                                                                          URL:tmpUrl
                                                                                      options:nil
                                                                                        error:&attachErr];
    if (attachment == nil) {
        [[NSFileManager defaultManager] removeItemAtPath:tmpPath error:nil];
        if (outError != NULL) {
            *outError = attachErr;
        }
        return nil;
    }
    return attachment;
}

/// Renders a crisp 224x224 PNG avatar from `src_path` to `dst_path` (used by Rust unit tests).
/// Returns 0 on success, -1 on invalid args or failure.
int friday_mac_render_avatar_png(const char *src_path, const char *dst_path) {
    @autoreleasepool {
        if (src_path == NULL || src_path[0] == '\0' || dst_path == NULL || dst_path[0] == '\0') {
            return -1;
        }
        NSString *nsSrc = [NSString stringWithUTF8String:src_path];
        NSString *nsDst = [NSString stringWithUTF8String:dst_path];
        if (nsSrc == nil || nsDst == nil) {
            return -1;
        }
        NSData *pngData = friday_render_crisp_avatar_png(nsSrc);
        if (pngData == nil) {
            return -1;
        }
        NSError *writeErr = nil;
        if (![pngData writeToFile:nsDst options:NSDataWritingAtomic error:&writeErr]) {
            return -1;
        }
        return 0;
    }
}

/// Schedules an immediate UNUserNotificationCenter banner with sound, userInfo["url"],
/// and dual-layer Pokemon avatar delivery (macOS 12+ INSendMessageIntent Communication Notification
/// with automatic UNNotificationAttachment fallback).
/// Returns:
///   0 = submitted to UNUserNotificationCenter
///  -1 = skipped safely (not running inside a .app bundle)
///  -2 = caught Objective-C exception
int friday_mac_notifications_send(
    const char *identifier,
    const char *title,
    const char *body,
    const char *url,
    const char *avatar_path,
    const char *sender_name,
    const char *conversation_id
) {
    @autoreleasepool {
        if (!friday_has_app_bundle()) {
            friday_log(@"UNUserNotificationCenter send skipped: process is not running inside a macOS .app bundle");
            return -1;
        }

        @try {
            UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
            if (gNotificationDelegate == nil) {
                gNotificationDelegate = [[FridayNotificationDelegate alloc] init];
            }
            if (center.delegate == nil) {
                center.delegate = gNotificationDelegate;
            }

            NSString *reqId = (identifier != NULL && identifier[0] != '\0')
                ? [NSString stringWithUTF8String:identifier]
                : [[NSUUID UUID] UUIDString];
            NSString *nsTitle = (title != NULL && title[0] != '\0')
                ? [NSString stringWithUTF8String:title]
                : @"FRIDAY";
            NSString *nsBody = (body != NULL) ? [NSString stringWithUTF8String:body] : @"";
            NSString *nsUrl = (url != NULL && url[0] != '\0')
                ? [NSString stringWithUTF8String:url]
                : @"";
            NSString *nsAvatarPath = (avatar_path != NULL && avatar_path[0] != '\0')
                ? [NSString stringWithUTF8String:avatar_path]
                : nil;
            NSString *nsSenderName = (sender_name != NULL && sender_name[0] != '\0')
                ? [NSString stringWithUTF8String:sender_name]
                : nil;
            NSString *nsConversationId = (conversation_id != NULL && conversation_id[0] != '\0')
                ? [NSString stringWithUTF8String:conversation_id]
                : nil;

            UNMutableNotificationContent *baseContent = [[UNMutableNotificationContent alloc] init];
            baseContent.title = nsTitle ?: @"FRIDAY";
            baseContent.body = nsBody ?: @"";
            baseContent.sound = [UNNotificationSound defaultSound];
            if (nsUrl.length > 0) {
                baseContent.userInfo = @{ @"url": nsUrl };
            }

            NSString *avatarModeOverride = [[NSProcessInfo processInfo].environment[@"FRIDAY_MAC_NOTIF_AVATAR_MODE"]
                stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]].lowercaseString;
            BOOL forceAttachment = [avatarModeOverride isEqualToString:@"attachment"];
            BOOL forceNone = [avatarModeOverride isEqualToString:@"none"];

            NSData *avatarPngData = forceNone ? nil : friday_render_crisp_avatar_png(nsAvatarPath);
            UNNotificationContent *finalContent = baseContent;
            NSString *avatarMode = @"none";

            if (avatarPngData != nil) {
                BOOL appliedCommIntent = NO;
                if (forceAttachment) {
                    friday_log([NSString stringWithFormat:
                                @"UNUserNotificationCenter skipping comm_intent id=%@ (FRIDAY_MAC_NOTIF_AVATAR_MODE=attachment)",
                                reqId]);
                } else if (@available(macOS 12.0, *)) {
                    NSString *personDisplayName = (nsTitle.length > 0)
                        ? nsTitle
                        : (nsSenderName.length > 0 ? nsSenderName : @"FRIDAY");
                    NSString *personBaseId = (nsSenderName.length > 0)
                        ? nsSenderName
                        : personDisplayName;
                    NSString *avatarTag = nsAvatarPath.lastPathComponent ?: @"";
                    NSString *convId = (nsConversationId.length > 0) ? nsConversationId : reqId;
                    NSString *personId = (avatarTag.length > 0)
                        ? [NSString stringWithFormat:@"%@::%@::%@", convId, personBaseId, avatarTag]
                        : [NSString stringWithFormat:@"%@::%@", convId, personBaseId];

                    INPersonHandle *handle = [[INPersonHandle alloc] initWithValue:personId
                                                                              type:INPersonHandleTypeUnknown];
                    INImage *avatarImage = [INImage imageWithImageData:avatarPngData];
                    INPerson *sender = [[INPerson alloc] initWithPersonHandle:handle
                                                               nameComponents:nil
                                                                  displayName:personDisplayName
                                                                        image:avatarImage
                                                            contactIdentifier:nil
                                                             customIdentifier:personId
                                                                         isMe:NO
                                                               suggestionType:INPersonSuggestionTypeNone];

                    INSendMessageIntent *intent = [[INSendMessageIntent alloc] initWithRecipients:nil
                                                                              outgoingMessageType:INOutgoingMessageTypeOutgoingMessageText
                                                                                          content:nil
                                                                               speakableGroupName:nil
                                                                           conversationIdentifier:convId
                                                                                      serviceName:nil
                                                                                           sender:sender
                                                                                      attachments:nil];

                    INInteraction *interaction = [[INInteraction alloc] initWithIntent:intent response:nil];
                    interaction.direction = INInteractionDirectionIncoming;
                    [interaction donateInteractionWithCompletion:nil];

                    NSError *intentErr = nil;
                    UNNotificationContent *updatedContent = [baseContent contentByUpdatingWithProvider:intent
                                                                                                 error:&intentErr];
                    if (updatedContent != nil && intentErr == nil) {
                        finalContent = updatedContent;
                        avatarMode = @"comm_intent";
                        appliedCommIntent = YES;
                    } else {
                        friday_log([NSString stringWithFormat:
                                    @"UNUserNotificationCenter comm_intent unavailable id=%@ (falling back to attachment): domain=%@ code=%ld desc=%@",
                                    reqId,
                                    intentErr.domain ?: @"(nil)",
                                    (long)intentErr.code,
                                    intentErr.localizedDescription ?: @"(nil)"]);
                    }
                }

                if (!appliedCommIntent) {
                    NSError *attachErr = nil;
                    UNNotificationAttachment *attachment = friday_create_temp_png_attachment(avatarPngData, &attachErr);
                    if (attachment != nil) {
                        UNMutableNotificationContent *attachedContent = [baseContent mutableCopy];
                        attachedContent.attachments = @[attachment];
                        finalContent = attachedContent;
                        avatarMode = @"attachment_fallback";
                    } else {
                        friday_log([NSString stringWithFormat:
                                    @"UNUserNotificationCenter attachment fallback failed id=%@: domain=%@ code=%ld desc=%@",
                                    reqId,
                                    attachErr.domain ?: @"(nil)",
                                    (long)attachErr.code,
                                    attachErr.localizedDescription ?: @"(nil)"]);
                        avatarMode = @"none";
                    }
                }
            }

            UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:reqId
                                                                                  content:finalContent
                                                                                  trigger:nil];

            [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings * _Nonnull settings) {
                if (settings.authorizationStatus == UNAuthorizationStatusDenied) {
                    friday_log(@"UNUserNotificationCenter warning: authorizationStatus=Denied for com.friday.workbench (check System Settings > Notifications > FRIDAY)");
                }
            }];

            [center addNotificationRequest:request
                     withCompletionHandler:^(NSError * _Nullable error) {
                if (error != nil) {
                    if ([avatarMode isEqualToString:@"comm_intent"] && avatarPngData != nil) {
                        friday_log([NSString stringWithFormat:
                                    @"UNUserNotificationCenter comm_intent rejected id=%@ (retrying with attachment_fallback): domain=%@ code=%ld desc=%@",
                                    reqId, error.domain ?: @"(nil)", (long)error.code, error.localizedDescription ?: @"(nil)"]);
                        UNMutableNotificationContent *retryContent = [baseContent mutableCopy];
                        NSError *retryAttachErr = nil;
                        UNNotificationAttachment *retryAttachment = friday_create_temp_png_attachment(avatarPngData, &retryAttachErr);
                        NSString *retryMode = @"none";
                        if (retryAttachment != nil) {
                            retryContent.attachments = @[retryAttachment];
                            retryMode = @"attachment_fallback";
                        } else if (retryAttachErr != nil) {
                            friday_log([NSString stringWithFormat:
                                        @"UNUserNotificationCenter retry attachment failed id=%@: domain=%@ code=%ld desc=%@",
                                        reqId,
                                        retryAttachErr.domain ?: @"(nil)",
                                        (long)retryAttachErr.code,
                                        retryAttachErr.localizedDescription ?: @"(nil)"]);
                        }
                        UNNotificationRequest *retryRequest = [UNNotificationRequest requestWithIdentifier:reqId
                                                                                                   content:retryContent
                                                                                                   trigger:nil];
                        [[UNUserNotificationCenter currentNotificationCenter]
                            addNotificationRequest:retryRequest
                             withCompletionHandler:^(NSError * _Nullable retryError) {
                            if (retryError != nil) {
                                friday_log([NSString stringWithFormat:
                                            @"UNUserNotificationCenter addNotificationRequest fallback failed id=%@ avatar_mode=%@: domain=%@ code=%ld desc=%@",
                                            reqId, retryMode, retryError.domain ?: @"(nil)", (long)retryError.code, retryError.localizedDescription ?: @"(nil)"]);
                            } else {
                                friday_log([NSString stringWithFormat:
                                            @"UNUserNotificationCenter delivered id=%@ title=\"%@\" avatar_mode=%@ url=%@",
                                            reqId, retryContent.title, retryMode, nsUrl]);
                            }
                        }];
                        return;
                    }
                    friday_log([NSString stringWithFormat:
                                @"UNUserNotificationCenter addNotificationRequest failed id=%@ avatar_mode=%@: domain=%@ code=%ld desc=%@",
                                reqId, avatarMode, error.domain ?: @"(nil)", (long)error.code, error.localizedDescription ?: @"(nil)"]);
                } else {
                    friday_log([NSString stringWithFormat:
                                @"UNUserNotificationCenter delivered id=%@ title=\"%@\" avatar_mode=%@ url=%@",
                                reqId, finalContent.title, avatarMode, nsUrl]);
                }
            }];

            return 0;
        } @catch (NSException *ex) {
            friday_log([NSString stringWithFormat:
                        @"UNUserNotificationCenter send exception: %@ (%@)", ex.name, ex.reason]);
            return -2;
        }
    }
}
