import HADevice from './base'
import { Device as Thinq2Device } from '../thinq2/device'
import { type Connection } from '../homeassistant'
import { type Metadata } from '../thinq'
import { allowExtendedType } from '@/util/casting'
import AABBDevice from './aabb_device'
import { Enum } from '@/util/enum'

// LG LREN6321VE electric range, reporting modelName "WLREN6321" (deviceType 301, "NovabasicElec").
//
// It sends 0x40 0xEC status frames: a previous and a current 115-byte record, the current one last.
// Every offset below was read off captures of the physical panel (door, timer and each of the six
// cook modes). The record is much larger than the ranges' 62 bytes and its layout differs from them,
// so the sibling handlers' offsets do not apply. Only the oven part is decoded so far, not individual cooktop burners.
// Cooking stays read-only (remote start is interlocked); the Preference settings are read back from the
// record and written like the LG app does.

const CLASS_BYTE = 0x40
const STATUS_RECORD_LENGTH = 115

// The same status query LG's cloud sends the other ovens. This one answers it with a single 0x40 0xEB record.
const STATUS_QUERY = 'f0ed114101000000181a0207080c14191a1e262b30353a00000000000000000000000000'

// Status byte 0: bit 0 is the 12-hour clock, bit 1 is Auto Time Sync.
const CLOCK_FLAGS_OFFSET = 0
const CLOCK_12_HOUR_MASK = 0x01
const CLOCK_AUTO_SYNC_MASK = 0x02

// Preference settings, as the status record reports them.
const AUTO_CONVERSION_OFFSET = 1
const TEMPERATURE_UNIT_OFFSET = 2
const TEMPERATURE_ADJUSTMENT_OFFSET = 3 // signed degrees F
const PREHEAT_ALARM_LIGHT_OFFSET = 5
const BEEPER_VOLUME_OFFSET = 6
const COOKTOP_BEEPER_VOLUME_OFFSET = 9 // the cooktop on-alert volume

// Byte 11 holds the panel lock and Remote Start bits. Its 0x08 bit follows neither the door nor the cook, so it is not decoded.
const PANEL_FLAGS_OFFSET = 11
// The door bit sits in byte 27, which also carries a cooking bit; it holds while the door is open.
const DOOR_FLAGS_OFFSET = 27
const DOOR_OPEN_MASK = 0x04
// Set while the panel's Remote Start button is on, which the oven needs before it accepts a remote cook.
const REMOTE_START_MASK = 0x10
// Set while the panel is locked (hold CLEAR/OFF for 3 seconds).
const CONTROL_LOCK_MASK = 0x01
// Set while any burner is on; the record says nothing about which burner or its level.
const COOKTOP_ON_OFFSET = 60
const STATE_OFFSET = 14
const MODE_OFFSET = 15
// A cook started from the app reports its operation with this bit set, as the sibling ovens do.
const REMOTE_COOK_FLAG = 0x80
const SET_TEMPERATURE_OFFSET = 21
const BROIL_LEVEL_OFFSET = 32
// Degrees F as a 16-bit value, climbing in steps of 5 while preheating; 0 when the oven is idle.
const CURRENT_TEMPERATURE_OFFSET = 23
// Time left in a timed cook: seconds, minutes, hours, counting down once a second; zero when none is set.
const COOK_SECONDS_OFFSET = 16
const COOK_MINUTES_OFFSET = 17
const COOK_HOURS_OFFSET = 18
// Seconds, minutes, hours: the same order as the other ovens' timer.
const TIMER_SECONDS_OFFSET = 28
const TIMER_MINUTES_OFFSET = 29
const TIMER_HOURS_OFFSET = 30

// The oven goes straight to Cooking for Broil, Warm and Air Fry and to Preheating for the baking modes.
// Cooling and Cleaning, and the two clean modes, are taken from the sibling WLREL6323S; this oven has not shown them yet.
const OVEN_STATES = Enum.of({
    Idle: 0x00,
    Preheating: 0x01,
    Cooking: 0x02,
    Cooling: 0x04,
    Cleaning: 0x09,
})
// Panel-started Broil showed 3 and then 1 in this byte; the app's Broil High start produced 3.
const BROIL_LEVELS = Enum.of({ High: 0x03, Low: 0x01 })
const OVEN_MODES = Enum.of({
    None: 0x00,
    Bake: 0x01,
    'Convection Bake': 0x03,
    'Convection Roast': 0x04,
    Broil: 0x07,
    Warm: 0x08,
    EasyClean: 0x0d,
    'Self Clean': 0x0f,
    'Air Fry': 0x10,
})

// The app writes every Preference row in one frame (F0 43 21 0E, 14 bytes, then a fixed 15-byte tail) and
// marks each row it leaves alone with 0x80. These are the payload indexes of the rows handled here.
const PREFERENCE_PREFIX = Buffer.from([0xf0, 0x43, 0x21, 0x0e])
const PREFERENCE_NO_CHANGE = 0x80
const PREFERENCE_ROWS = 14
const PREFERENCE_FF_INDEX = 11
const PREFERENCE_TAIL = Buffer.from('800000808080808000000000000080', 'hex')
const AUTO_CONVERSION_INDEX = 3
const TEMPERATURE_ADJUSTMENT_UNIT_INDEX = 4 // 0 = degrees F; the record always reports F
const TEMPERATURE_ADJUSTMENT_INDEX = 5
const PREHEAT_ALARM_LIGHT_INDEX = 7
const BEEPER_VOLUME_INDEX = 8
const COOKTOP_BEEPER_VOLUME_INDEX = 12
const TEMPERATURE_UNIT_INDEX = 9

// The clock rides in the same frame, after the 14 rows: no-change marker, PM flag, year (2 bytes),
// month, day, seconds and the Auto Time Sync flag. The app always sends the 12/24-hour mode and the
// Auto Time Sync flag with the time, so a sync echoes the ones the oven reports.
const CLOCK_ROW_HOUR = 0
const CLOCK_ROW_MINUTE = 1
const CLOCK_ROW_HOUR_MODE = 2
const CLOCK_TAIL_PM = 1
const CLOCK_TAIL_YEAR = 2
const CLOCK_TAIL_MONTH = 4
const CLOCK_TAIL_DAY = 5
const CLOCK_TAIL_SECOND = 6
const CLOCK_TAIL_AUTO_SYNC = 7
// HA fills in its own local time, so the oven gets the right zone whatever the server is set to.
// A remote cook as the LG app sends it: operation, four zero bytes, setpoint, hours, minutes, then six zero bytes.
// The oven only accepts it while Remote Start is armed on the panel and refuses it otherwise.
const REMOTE_START_PREFIX = Buffer.from([0xf0, 0x43, 0x20, 0x0b])
// The start frame carries the same code the panel reports for the mode; every mode here was captured from the app.
const REMOTE_MODES = Enum.of({
    Bake: 0x01,
    'Convection Bake': 0x03,
    'Convection Roast': 0x04,
    'Broil High': 0x07,
    'Broil Low': 0x07,
    'Air Fry': 0x10,
    Warm: 0x08,
    EasyClean: 0x0d,
})
// EasyClean carries a 1 in the fourth byte after the operation and no setpoint or time: the oven picks ten minutes.
// Warm was started from the app with a setpoint and cook time of zero, so those staged values are not sent.
// Broil has no setpoint: the start frame carries the level in the byte after the operation instead.
// The level the start frame carries is the same value the status byte reports.
const BROIL_START_LEVELS: Record<string, number> = { 'Broil High': 0x03, 'Broil Low': 0x01 }
const CANCEL_COOK = Buffer.from([0xf0, 0x44, 0x00])
const MIN_REMOTE_TEMPERATURE = 170
const MAX_REMOTE_TEMPERATURE = 550
const REMOTE_TEMPERATURE_STEP = 5
const MAX_REMOTE_COOK_MINUTES = 719
// The app sends seconds, minutes, hours ahead of three no-change bytes; all zero cancels the timer.
const TIMER_COMMAND_PREFIX = Buffer.from([0xf0, 0x43, 0x23, 0x06])
const TIMER_COMMAND_TAIL = Buffer.from([0x80, 0x80, 0x80, 0x00, 0x00])
const TIMER_PATTERN = /^(\d{2}):([0-5]\d):([0-5]\d)$/
// The app's own picker limit is not known, so stay under twelve hours.
const MAX_TIMER_HOURS = 11
const CLOCK_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/

const BEEPER_VOLUMES = Enum.of({ High: 0x02, Low: 0x01, Mute: 0x00 })
// The display unit only; the status record keeps reporting degrees F.
const TEMPERATURE_UNITS = Enum.of({ '°F': 0x00, '°C': 0x01 })
const MIN_TEMPERATURE_ADJUSTMENT = -35
const MAX_TEMPERATURE_ADJUSTMENT = 35

export default class Device extends AABBDevice {
    // The 12-hour and Auto Time Sync flags of the last status record; unknown until one arrives.
    private clockFlags?: number
    // The Bake the Start button sends, staged in memory like the sibling ovens.
    private remoteMode: (typeof REMOTE_MODES.options)[number] = 'Bake'
    private remoteTemperature = 350
    private remoteCookMinutes = 30

    constructor(HA: Connection, thinq: Thinq2Device, meta: Metadata) {
        super(HA, thinq, false)
        this.setConfig(
            allowExtendedType({
                ...HADevice.config(meta, { name: 'LG Electric Range' }),
                components: {
                    oven_status: {
                        platform: 'sensor',
                        device_class: 'enum',
                        icon: 'mdi:stove',
                        unique_id: '$deviceid-oven_status',
                        state_topic: '$this/oven_status',
                        name: 'Oven Status',
                        options: OVEN_STATES.options,
                    },
                    oven_mode: {
                        platform: 'sensor',
                        device_class: 'enum',
                        icon: 'mdi:chef-hat',
                        unique_id: '$deviceid-oven_mode',
                        state_topic: '$this/oven_mode',
                        name: 'Oven Mode',
                        options: OVEN_MODES.options,
                    },
                    oven_set_temperature: {
                        platform: 'sensor',
                        device_class: 'temperature',
                        icon: 'mdi:thermometer-chevron-up',
                        unique_id: '$deviceid-oven_set_temperature',
                        state_topic: '$this/oven_set_temperature',
                        name: 'Oven Set Temperature',
                        unit_of_measurement: '°F',
                    },
                    oven_temperature: {
                        platform: 'sensor',
                        device_class: 'temperature',
                        state_class: 'measurement',
                        icon: 'mdi:thermometer',
                        unique_id: '$deviceid-oven_temperature',
                        state_topic: '$this/oven_temperature',
                        name: 'Oven Temperature',
                        unit_of_measurement: '°F',
                    },
                    broil_level: {
                        platform: 'sensor',
                        device_class: 'enum',
                        icon: 'mdi:fire',
                        unique_id: '$deviceid-broil_level',
                        state_topic: '$this/broil_level',
                        name: 'Broil Level',
                        options: BROIL_LEVELS.options,
                    },
                    oven_door: {
                        platform: 'binary_sensor',
                        device_class: 'door',
                        unique_id: '$deviceid-oven_door',
                        state_topic: '$this/oven_door',
                        name: 'Oven Door',
                        payload_on: 'ON',
                        payload_off: 'OFF',
                    },
                    control_lock: {
                        platform: 'binary_sensor',
                        icon: 'mdi:lock',
                        unique_id: '$deviceid-control_lock',
                        state_topic: '$this/control_lock',
                        payload_on: 'ON',
                        payload_off: 'OFF',
                        name: 'Control Lock',
                    },
                    remote_start: {
                        platform: 'binary_sensor',
                        icon: 'mdi:remote',
                        unique_id: '$deviceid-remote_start',
                        state_topic: '$this/remote_start',
                        payload_on: 'ON',
                        payload_off: 'OFF',
                        name: 'Remote Start Ready',
                    },
                    cooktop_on: {
                        platform: 'binary_sensor',
                        icon: 'mdi:stove',
                        unique_id: '$deviceid-cooktop_on',
                        state_topic: '$this/cooktop_on',
                        payload_on: 'ON',
                        payload_off: 'OFF',
                        name: 'Cooktop On',
                    },
                    remote_mode: {
                        platform: 'select',
                        icon: 'mdi:chef-hat',
                        unique_id: '$deviceid-remote_mode',
                        state_topic: '$this/remote_mode',
                        command_topic: '$this/remote_mode/set',
                        options: REMOTE_MODES.options,
                        name: 'Remote Cook Mode',
                    },
                    remote_temperature: {
                        platform: 'number',
                        device_class: 'temperature',
                        icon: 'mdi:thermometer-chevron-up',
                        unique_id: '$deviceid-remote_temperature',
                        state_topic: '$this/remote_temperature',
                        command_topic: '$this/remote_temperature/set',
                        unit_of_measurement: '°F',
                        min: MIN_REMOTE_TEMPERATURE,
                        max: MAX_REMOTE_TEMPERATURE,
                        step: REMOTE_TEMPERATURE_STEP,
                        mode: 'box',
                        name: 'Remote Cook Temperature',
                    },
                    remote_cook_time: {
                        platform: 'number',
                        device_class: 'duration',
                        icon: 'mdi:timer-outline',
                        unique_id: '$deviceid-remote_cook_time',
                        state_topic: '$this/remote_cook_time',
                        command_topic: '$this/remote_cook_time/set',
                        unit_of_measurement: 'min',
                        min: 1,
                        max: MAX_REMOTE_COOK_MINUTES,
                        step: 1,
                        mode: 'box',
                        name: 'Remote Cook Time',
                    },
                    remote_start_cook: {
                        platform: 'button',
                        icon: 'mdi:play-circle-outline',
                        unique_id: '$deviceid-remote_start_cook',
                        command_topic: '$this/remote_start_cook/set',
                        payload_press: 'PRESS',
                        name: 'Start Cook',
                        availability: [
                            { topic: '$this/availability' },
                            { topic: '$rethink/availability' },
                            { topic: '$this/remote_start', payload_available: 'ON', payload_not_available: 'OFF' },
                        ],
                        availability_mode: 'all',
                    },
                    cancel_cook: {
                        platform: 'button',
                        icon: 'mdi:stop-circle-outline',
                        unique_id: '$deviceid-cancel_cook',
                        command_topic: '$this/cancel_cook/set',
                        payload_press: 'PRESS',
                        name: 'Cancel Cook',
                    },
                    cook_time_remaining: {
                        platform: 'sensor',
                        icon: 'mdi:timer-sand',
                        unique_id: '$deviceid-cook_time_remaining',
                        state_topic: '$this/cook_time_remaining',
                        name: 'Cook Time Remaining',
                    },
                    timer: {
                        platform: 'text',
                        icon: 'mdi:timer',
                        unique_id: '$deviceid-timer',
                        state_topic: '$this/timer',
                        command_topic: '$this/timer/set',
                        pattern: '^\\d{2}:[0-5]\\d:[0-5]\\d$',
                        name: 'Timer',
                    },
                    timer_stop: {
                        platform: 'button',
                        icon: 'mdi:timer-off-outline',
                        unique_id: '$deviceid-timer_stop',
                        command_topic: '$this/timer_stop/set',
                        payload_press: 'PRESS',
                        name: 'Stop Timer',
                    },
                    clock_sync: {
                        platform: 'button',
                        icon: 'mdi:clock-check-outline',
                        entity_category: 'config',
                        unique_id: '$deviceid-clock_sync',
                        command_topic: '$this/clock_sync/set',
                        command_template: "{{ now().strftime('%Y-%m-%d %H:%M:%S') }}",
                        name: 'Sync Clock',
                    },
                    beeper_volume: {
                        platform: 'select',
                        icon: 'mdi:volume-high',
                        unique_id: '$deviceid-beeper_volume',
                        state_topic: '$this/beeper_volume',
                        command_topic: '$this/beeper_volume/set',
                        options: BEEPER_VOLUMES.options,
                        name: 'Beeper Volume',
                    },
                    cooktop_beeper_volume: {
                        platform: 'select',
                        icon: 'mdi:volume-high',
                        unique_id: '$deviceid-cooktop_beeper_volume',
                        state_topic: '$this/cooktop_beeper_volume',
                        command_topic: '$this/cooktop_beeper_volume/set',
                        options: BEEPER_VOLUMES.options,
                        name: 'Cooktop Beeper Volume',
                    },
                    twelve_hour_clock: {
                        platform: 'binary_sensor',
                        icon: 'mdi:clock-time-three-outline',
                        entity_category: 'diagnostic',
                        unique_id: '$deviceid-twelve_hour_clock',
                        state_topic: '$this/twelve_hour_clock',
                        payload_on: 'ON',
                        payload_off: 'OFF',
                        name: '12-Hour Clock',
                    },
                    auto_time_sync: {
                        platform: 'binary_sensor',
                        icon: 'mdi:clock-check',
                        entity_category: 'diagnostic',
                        unique_id: '$deviceid-auto_time_sync',
                        state_topic: '$this/auto_time_sync',
                        payload_on: 'ON',
                        payload_off: 'OFF',
                        name: 'Auto Time Sync',
                    },
                    preheat_alarm_light: {
                        platform: 'switch',
                        icon: 'mdi:lightbulb-on-outline',
                        unique_id: '$deviceid-preheat_alarm_light',
                        state_topic: '$this/preheat_alarm_light',
                        command_topic: '$this/preheat_alarm_light/set',
                        payload_on: 'ON',
                        payload_off: 'OFF',
                        name: 'Preheating Alarm Light',
                    },
                    temperature_unit: {
                        platform: 'select',
                        icon: 'mdi:thermometer',
                        unique_id: '$deviceid-temperature_unit',
                        state_topic: '$this/temperature_unit',
                        command_topic: '$this/temperature_unit/set',
                        options: TEMPERATURE_UNITS.options,
                        name: 'Temperature Unit',
                    },
                    auto_conversion: {
                        platform: 'switch',
                        icon: 'mdi:thermometer-auto',
                        unique_id: '$deviceid-auto_conversion',
                        state_topic: '$this/auto_conversion',
                        command_topic: '$this/auto_conversion/set',
                        payload_on: 'ON',
                        payload_off: 'OFF',
                        name: 'Auto Conversion',
                    },
                    temperature_adjustment: {
                        platform: 'number',
                        device_class: 'temperature',
                        icon: 'mdi:thermometer-plus',
                        unique_id: '$deviceid-temperature_adjustment',
                        state_topic: '$this/temperature_adjustment',
                        command_topic: '$this/temperature_adjustment/set',
                        unit_of_measurement: '°F',
                        min: MIN_TEMPERATURE_ADJUSTMENT,
                        max: MAX_TEMPERATURE_ADJUSTMENT,
                        step: 1,
                        mode: 'box',
                        name: 'Temperature Adjustment',
                    },
                },
            }),
        )
    }

    start() {
        this.send(Buffer.from(STATUS_QUERY, 'hex'))
    }

    processAABB(buf: Buffer) {
        if (this.processCommonStatus(buf, CLASS_BYTE, STATUS_RECORD_LENGTH, this.publishStatus)) return

        this.log('undecoded frame', buf.toString('hex'))
    }

    publishStatus(current: Buffer) {
        this.clockFlags = current[CLOCK_FLAGS_OFFSET]
        this.publishProperty('oven_status', this.formatEnum('state', OVEN_STATES, current[STATE_OFFSET]))
        this.publishProperty('oven_mode', this.formatEnum('mode', OVEN_MODES, current[MODE_OFFSET] & ~REMOTE_COOK_FLAG))

        const setTemperature = current.readUInt16BE(SET_TEMPERATURE_OFFSET)
        // Zero while no cook is programmed and for modes without a setpoint (Broil, Warm)
        this.publishProperty('oven_set_temperature', setTemperature === 0 ? undefined : setTemperature)

        this.publishProperty('broil_level', BROIL_LEVELS.map(current[BROIL_LEVEL_OFFSET]))

        const temperature = current.readUInt16BE(CURRENT_TEMPERATURE_OFFSET)
        this.publishProperty('oven_temperature', temperature === 0 ? undefined : temperature)

        const doorOpen = (current[DOOR_FLAGS_OFFSET] & DOOR_OPEN_MASK) !== 0
        this.publishProperty('control_lock', (current[PANEL_FLAGS_OFFSET] & CONTROL_LOCK_MASK) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('remote_start', (current[PANEL_FLAGS_OFFSET] & REMOTE_START_MASK) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('cooktop_on', current[COOKTOP_ON_OFFSET] ? 'ON' : 'OFF')
        this.publishProperty('oven_door', doorOpen ? 'ON' : 'OFF')

        this.publishProperty('beeper_volume', BEEPER_VOLUMES.map(current[BEEPER_VOLUME_OFFSET]))
        this.publishProperty('cooktop_beeper_volume', BEEPER_VOLUMES.map(current[COOKTOP_BEEPER_VOLUME_OFFSET]))
        this.publishProperty(
            'twelve_hour_clock',
            (current[CLOCK_FLAGS_OFFSET] & CLOCK_12_HOUR_MASK) !== 0 ? 'ON' : 'OFF',
        )
        this.publishProperty(
            'auto_time_sync',
            (current[CLOCK_FLAGS_OFFSET] & CLOCK_AUTO_SYNC_MASK) !== 0 ? 'ON' : 'OFF',
        )
        this.publishProperty('preheat_alarm_light', current[PREHEAT_ALARM_LIGHT_OFFSET] ? 'ON' : 'OFF')
        this.publishProperty('temperature_unit', TEMPERATURE_UNITS.map(current[TEMPERATURE_UNIT_OFFSET]))
        this.publishProperty('auto_conversion', current[AUTO_CONVERSION_OFFSET] ? 'ON' : 'OFF')
        this.publishProperty('temperature_adjustment', current.readInt8(TEMPERATURE_ADJUSTMENT_OFFSET))

        this.publishProperty('remote_mode', this.remoteMode)
        this.publishProperty('remote_temperature', this.remoteTemperature)
        this.publishProperty('remote_cook_time', this.remoteCookMinutes)
        this.publishProperty(
            'cook_time_remaining',
            Device.clock(current[COOK_HOURS_OFFSET], current[COOK_MINUTES_OFFSET], current[COOK_SECONDS_OFFSET]),
        )
        this.publishProperty(
            'timer',
            Device.clock(current[TIMER_HOURS_OFFSET], current[TIMER_MINUTES_OFFSET], current[TIMER_SECONDS_OFFSET]),
        )
    }

    setProperty(prop: string, mqttValue: string) {
        const payload = Device.preferencePayload()
        if (prop === 'beeper_volume' || prop === 'cooktop_beeper_volume') {
            const volume = BEEPER_VOLUMES.unmap(mqttValue)
            if (volume === undefined) return
            payload[prop === 'beeper_volume' ? BEEPER_VOLUME_INDEX : COOKTOP_BEEPER_VOLUME_INDEX] = volume
        } else if (prop === 'temperature_unit') {
            const unit = TEMPERATURE_UNITS.unmap(mqttValue)
            if (unit === undefined) return
            payload[TEMPERATURE_UNIT_INDEX] = unit
        } else if (prop === 'preheat_alarm_light' || prop === 'auto_conversion') {
            if (mqttValue !== 'ON' && mqttValue !== 'OFF') return
            const index = prop === 'auto_conversion' ? AUTO_CONVERSION_INDEX : PREHEAT_ALARM_LIGHT_INDEX
            payload[index] = mqttValue === 'ON' ? 1 : 0
        } else if (prop === 'temperature_adjustment') {
            const degrees = Number(mqttValue)
            if (
                !Number.isInteger(degrees) ||
                degrees < MIN_TEMPERATURE_ADJUSTMENT ||
                degrees > MAX_TEMPERATURE_ADJUSTMENT
            )
                return
            payload[TEMPERATURE_ADJUSTMENT_UNIT_INDEX] = 0
            payload[TEMPERATURE_ADJUSTMENT_INDEX] = degrees & 0xff
        } else if (prop === 'clock_sync') {
            this.syncClock(mqttValue)
            return
        } else if (prop === 'timer') {
            const match = TIMER_PATTERN.exec(mqttValue)
            if (!match) return
            const [hours, minutes, seconds] = match.slice(1).map(Number)
            if (hours <= MAX_TIMER_HOURS) this.sendTimer(hours, minutes, seconds)
            return
        } else if (prop === 'remote_mode') {
            const mode = REMOTE_MODES.options.find((m) => m === mqttValue)
            if (mode === undefined) return
            this.remoteMode = mode
            this.publishProperty(prop, mode)
            return
        } else if (prop === 'remote_temperature' || prop === 'remote_cook_time') {
            this.stageRemoteCook(prop, mqttValue)
            return
        } else if (prop === 'remote_start_cook') {
            if (mqttValue === 'PRESS') this.sendRemoteCook()
            return
        } else if (prop === 'cancel_cook') {
            if (mqttValue === 'PRESS') this.send(CANCEL_COOK)
            return
        } else if (prop === 'timer_stop') {
            if (mqttValue === 'PRESS') this.sendTimer(0, 0, 0)
            return
        } else {
            this.log('unknown property', prop)
            return
        }
        this.send(Buffer.concat([PREFERENCE_PREFIX, payload]))
    }

    stageRemoteCook(prop: string, mqttValue: string) {
        if (!/^\d+$/.test(mqttValue.trim())) return
        const value = Number(mqttValue.trim())
        if (prop === 'remote_temperature') {
            if (value < MIN_REMOTE_TEMPERATURE || value > MAX_REMOTE_TEMPERATURE || value % REMOTE_TEMPERATURE_STEP)
                return
            this.remoteTemperature = value
        } else {
            if (value < 1 || value > MAX_REMOTE_COOK_MINUTES) return
            this.remoteCookMinutes = value
        }
        this.publishProperty(prop, value)
    }

    sendRemoteCook() {
        const noSetpoint = this.remoteMode === 'Warm' || this.remoteMode === 'EasyClean'
        const easyClean = this.remoteMode === 'EasyClean'
        const minutes = noSetpoint ? 0 : this.remoteCookMinutes
        const broilLevel = BROIL_START_LEVELS[this.remoteMode]
        const broil = broilLevel !== undefined
        const temperature = broil || noSetpoint ? 0 : this.remoteTemperature
        const frame = [
            REMOTE_MODES.unmap(this.remoteMode)!,
            broil ? broilLevel : 0,
            0,
            0,
            easyClean ? 1 : 0,
            temperature >> 8,
            temperature & 0xff,
        ]
        this.send(
            Buffer.concat([
                REMOTE_START_PREFIX,
                Buffer.from([...frame, Math.floor(minutes / 60), minutes % 60, 0, 0, 0, 0, 0, 0]),
            ]),
        )
    }

    sendTimer(hours: number, minutes: number, seconds: number) {
        this.send(Buffer.concat([TIMER_COMMAND_PREFIX, Buffer.from([seconds, minutes, hours]), TIMER_COMMAND_TAIL]))
    }

    syncClock(localTime: string) {
        const match = CLOCK_PATTERN.exec(localTime)
        if (!match) return

        if (this.clockFlags === undefined) {
            this.log('clock sync: no status received yet')
            return
        }

        const [year, month, day, hours, minutes, seconds] = match.slice(1).map(Number)
        if (month < 1 || month > 12 || day < 1 || day > 31 || hours > 23 || minutes > 59 || seconds > 59) return

        const twelveHour = (this.clockFlags & CLOCK_12_HOUR_MASK) !== 0
        const payload = Device.preferencePayload()
        payload[CLOCK_ROW_HOUR] = twelveHour ? hours % 12 || 12 : hours
        payload[CLOCK_ROW_MINUTE] = minutes
        payload[CLOCK_ROW_HOUR_MODE] = twelveHour ? 1 : 0
        const tail = PREFERENCE_ROWS
        payload[tail + CLOCK_TAIL_PM] = hours >= 12 ? 1 : 0
        payload.writeUInt16BE(year, tail + CLOCK_TAIL_YEAR)
        payload[tail + CLOCK_TAIL_MONTH] = month
        payload[tail + CLOCK_TAIL_DAY] = day
        payload[tail + CLOCK_TAIL_SECOND] = seconds
        payload[tail + CLOCK_TAIL_AUTO_SYNC] = (this.clockFlags & CLOCK_AUTO_SYNC_MASK) !== 0 ? 1 : 0
        this.send(Buffer.concat([PREFERENCE_PREFIX, payload]))
    }

    static clock(hours: number, minutes: number, seconds: number) {
        return [hours, minutes, seconds].map((v) => String(v).padStart(2, '0')).join(':')
    }

    static preferencePayload() {
        const rows = Buffer.alloc(PREFERENCE_ROWS, PREFERENCE_NO_CHANGE)
        rows[PREFERENCE_FF_INDEX] = 0xff
        return Buffer.concat([rows, PREFERENCE_TAIL])
    }

    // HA rejects any value outside the declared options, so an undecoded byte is published as
    // undefined, which reaches HA as 'None', rather than as a raw number.
    formatEnum(what: string, table: Enum<string>, value: number) {
        const label = table.map(value)
        if (label === undefined) this.log(`undecoded oven ${what}`, value.toString(16))
        return label
    }
}
