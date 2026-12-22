// "Keyboard navigation" of the system settings switched on for one process (DYLD_INSERT_LIBRARIES): AppKit asks for it
// once, before any test runs. The user's own setting is neither read nor written.
#include <CoreFoundation/CoreFoundation.h>

static bool asked(CFStringRef key) { return key && CFEqual(key, CFSTR("AppleKeyboardUIMode")); }
static CFTypeRef on(void) {
    int two = 2;
    return CFNumberCreate(NULL, kCFNumberIntType, &two);
}

static CFPropertyListRef appValue(CFStringRef key, CFStringRef app) { return asked(key) ? on() : CFPreferencesCopyAppValue(key, app); }
static CFPropertyListRef value(CFStringRef key, CFStringRef app, CFStringRef user, CFStringRef host) {
    return asked(key) ? on() : CFPreferencesCopyValue(key, app, user, host);
}

__attribute__((used, section("__DATA,__interpose"))) static const struct { const void *ours, *theirs; } instead[] = {
    { (const void *)appValue, (const void *)CFPreferencesCopyAppValue },
    { (const void *)value, (const void *)CFPreferencesCopyValue },
};
