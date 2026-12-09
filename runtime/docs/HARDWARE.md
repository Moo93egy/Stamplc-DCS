# StamPLC hardware reference (as used by the runtime)

Source: M5Stack docs for StamPLC, SKU K141 (https://docs.m5stack.com/en/core/StamPLC) and the
official M5StamPLC Arduino library. Checked 2026-12-06.

| Item | Detail |
|---|---|
| Controller | Stamp-S3A, ESP32-S3FN8, dual-core LX7 240 MHz, 8 MB flash, **no PSRAM**, ~320 KB SRAM |
| Power | DC 6–36 V (DC5521 jack or terminals), 1 A |
| Digital inputs | 8 × opto-isolated, DC 5–36 V, sink or source wiring via COM |
| Relay outputs | 4 × relay, AC 5 A @ 250 V / DC 5 A @ 28 V |
| Display | 1.14" ST7789v2, 135 × 240 |
| HMI | 3 user buttons (A/B/C), RESET/BOOT button, buzzer, RGB status LED (on/off per colour) |
| Fieldbus | PWR-485 (SIT3088, HT3.96-4P), PWR-CAN (SIT1044, XT30). Their power pins carry VIN. |
| Sensors | INA226 (VIN voltage/current), LM75B (board temperature), RX8130CE RTC |
| Storage | microSD slot, 8 MB flash |
| Expansion | 2 × Grove HY2.0-4P (3.3 V logic), 2×8 StamPLC-Bus |

## Pin map

| Function | Pins |
|---|---|
| Internal I2C | SDA G13, SCL G15, INT G14, shared reset G3 |
| AW9523B @0x59 | relays 1–4 = P0_0..P0_3; inputs 1–8 = P0_4..P0_7, P1_4..P1_7 |
| PI4IOE5V6408 @0x43 | KEYA P2, KEYB P1, KEYC P0; RGB R P6, G P5, B P4; LCD backlight P7 |
| INA226 / LM75B / RX8130CE | I2C 0x40 / 0x48 / 0x32 |
| LCD | MOSI G8, SCK G7, DC G6, CS G12, RST G3 |
| microSD | MISO G9, CS G10, SCK G7, MOSI G8 |
| RS485 | TX G0 (also BOOT strap), RX G39, DIR G46 |
| CAN | TX G42, RX G43 |
| Buzzer | G44 |
| Grove PORT.A / PORT.C | G2/G1, G5/G4 |
| StamPLC-Bus custom | G40, G41; SPI CS G11 |

## How the runtime maps it (IEC addresses)

| Address | Type | Meaning |
|---|---|---|
| `%IX0.0`–`%IX0.7` | BOOL | DI1–DI8 |
| `%IX1.0`–`%IX1.2` | BOOL | Buttons A, B, C (1 = pressed) |
| `%ID4` | REAL | Board temperature °C (refreshed every ~300 ms) |
| `%ID8` | REAL | Supply voltage V (~300 ms) |
| `%ID12` | REAL | Supply current A (~300 ms) |
| `%QX0.0`–`%QX0.3` | BOOL | Relays 1–4 |
| `%QX1.0`–`%QX1.2` | BOOL | RGB LED red, green, blue |
| `%QX1.3` | BOOL | Buzzer (2.7 kHz) |

DI are read from the AW9523B at the start of every task run (one 2-byte I2C read, about 0.1 ms).
Relays, LED and buzzer are written at the end of every task run, only when a value changed.
Buttons and the analog values are read in the gaps between tasks.

RS485, CAN, Grove and microSD are not yet exposed to PLC programs (see README "Roadmap").
