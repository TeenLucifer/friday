/// Detects whether the OS menu bar / taskbar is currently using dark appearance.
///
/// - macOS: reads global `AppleInterfaceStyle` via CoreFoundation (in-process, zero subprocess).
/// - Windows: reads `HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize\SystemUsesLightTheme`.
/// - Other platforms: defaults to dark.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SystemTheme {
    Dark,
    Light,
}

#[cfg(target_os = "macos")]
pub fn detect_system_theme() -> SystemTheme {
    use std::ffi::{c_char, c_void};

    type CFStringRef = *const c_void;
    type CFPropertyListRef = *const c_void;
    type CFTypeRef = *const c_void;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFPreferencesAnyApplication: CFStringRef;
        fn CFPreferencesAppSynchronize(application_id: CFStringRef) -> u8;
        fn CFPreferencesCopyAppValue(key: CFStringRef, application_id: CFStringRef) -> CFPropertyListRef;
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> u8;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFRelease(cf: CFTypeRef);
    }

    unsafe {
        let key_cstr = b"AppleInterfaceStyle\0";
        let key = CFStringCreateWithCString(
            std::ptr::null(),
            key_cstr.as_ptr() as *const c_char,
            K_CF_STRING_ENCODING_UTF8,
        );
        if key.is_null() {
            return SystemTheme::Dark;
        }

        let _ = CFPreferencesAppSynchronize(kCFPreferencesAnyApplication);
        let value = CFPreferencesCopyAppValue(key, kCFPreferencesAnyApplication);
        CFRelease(key);

        if value.is_null() {
            // Absent AppleInterfaceStyle means macOS Light appearance.
            return SystemTheme::Light;
        }

        let mut is_dark = false;
        if CFGetTypeID(value) == CFStringGetTypeID() {
            let mut buf = [0u8; 64];
            if CFStringGetCString(
                value,
                buf.as_mut_ptr() as *mut c_char,
                buf.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
            ) != 0
            {
                if let Ok(text) = std::ffi::CStr::from_ptr(buf.as_ptr() as *const c_char).to_str() {
                    is_dark = text.eq_ignore_ascii_case("dark");
                }
            }
        }
        CFRelease(value);

        if is_dark {
            SystemTheme::Dark
        } else {
            SystemTheme::Light
        }
    }
}

#[cfg(target_os = "windows")]
pub fn detect_system_theme() -> SystemTheme {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey(
        "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
    ) {
        if let Ok(val) = key.get_value::<u32, _>("SystemUsesLightTheme") {
            return if val == 0 {
                SystemTheme::Dark
            } else {
                SystemTheme::Light
            };
        }
        if let Ok(val) = key.get_value::<u32, _>("AppsUseLightTheme") {
            return if val == 0 {
                SystemTheme::Dark
            } else {
                SystemTheme::Light
            };
        }
    }
    SystemTheme::Dark
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn detect_system_theme() -> SystemTheme {
    SystemTheme::Dark
}
