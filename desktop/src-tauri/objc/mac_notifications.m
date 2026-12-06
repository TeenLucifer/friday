#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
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

/// Schedules an immediate UNUserNotificationCenter banner with sound and userInfo["url"].
/// Returns:
///   0 = submitted to UNUserNotificationCenter
///  -1 = skipped safely (not running inside a .app bundle)
///  -2 = caught Objective-C exception
int friday_mac_notifications_send(
    const char *identifier,
    const char *title,
    const char *body,
    const char *url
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
            NSString *nsTitle = (title != NULL) ? [NSString stringWithUTF8String:title] : @"FRIDAY";
            NSString *nsBody = (body != NULL) ? [NSString stringWithUTF8String:body] : @"";
            NSString *nsUrl = (url != NULL && url[0] != '\0')
                ? [NSString stringWithUTF8String:url]
                : @"";

            UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
            content.title = nsTitle ?: @"FRIDAY";
            content.body = nsBody ?: @"";
            content.sound = [UNNotificationSound defaultSound];
            if (nsUrl.length > 0) {
                content.userInfo = @{ @"url": nsUrl };
            }

            UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:reqId
                                                                                  content:content
                                                                                  trigger:nil];

            [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings * _Nonnull settings) {
                if (settings.authorizationStatus == UNAuthorizationStatusDenied) {
                    friday_log(@"UNUserNotificationCenter warning: authorizationStatus=Denied for com.friday.workbench (check System Settings > Notifications > FRIDAY)");
                }
            }];

            [center addNotificationRequest:request
                     withCompletionHandler:^(NSError * _Nullable error) {
                if (error != nil) {
                    friday_log([NSString stringWithFormat:
                                @"UNUserNotificationCenter addNotificationRequest failed id=%@: domain=%@ code=%ld desc=%@",
                                reqId, error.domain, (long)error.code, error.localizedDescription]);
                } else {
                    friday_log([NSString stringWithFormat:
                                @"UNUserNotificationCenter delivered id=%@ title=\"%@\" url=%@",
                                reqId, content.title, nsUrl]);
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
