#include "settings.h"

#include <Preferences.h>

namespace settings {

static Settings s_cur;

Settings& get() { return s_cur; }

void load() {
    Preferences p;
    if (!p.begin("dev", true)) return;  // never saved: defaults
    s_cur.rsUnit = p.getUChar("unit", 1);
    s_cur.rsBaud = p.getULong("baud", 115200);
    s_cur.rsParity = static_cast<char>(p.getUChar("par", 'N'));
    s_cur.rsStop = p.getUChar("stop", 1);
    s_cur.keyBeep = p.getBool("beep", true);
    s_cur.tzHours = p.getChar("tz", 0);
    s_cur.screenOffMin = p.getUChar("scr", 0);
    s_cur.wifiEnabled = p.getBool("wifi", true);
    p.end();
    if (s_cur.rsUnit < 1 || s_cur.rsUnit > 247) s_cur.rsUnit = 1;
    if (s_cur.rsParity != 'N' && s_cur.rsParity != 'E' && s_cur.rsParity != 'O') s_cur.rsParity = 'N';
    if (s_cur.rsStop != 2) s_cur.rsStop = 1;
}

bool save() {
    Preferences p;
    if (!p.begin("dev", false)) return false;
    p.putUChar("unit", s_cur.rsUnit);
    p.putULong("baud", s_cur.rsBaud);
    p.putUChar("par", static_cast<uint8_t>(s_cur.rsParity));
    p.putUChar("stop", s_cur.rsStop);
    p.putBool("beep", s_cur.keyBeep);
    p.putChar("tz", s_cur.tzHours);
    p.putUChar("scr", s_cur.screenOffMin);
    p.putBool("wifi", s_cur.wifiEnabled);
    p.end();
    return true;
}

void factoryReset() {
    Preferences p;
    if (p.begin("dev", false)) { p.clear(); p.end(); }
    if (p.begin("net", false)) { p.clear(); p.end(); }
    s_cur = Settings{};
}

}  // namespace settings
