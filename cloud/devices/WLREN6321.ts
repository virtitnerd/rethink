import HADevice from './base'
import { Device as Thinq2Device } from '../thinq2/device'
import { type Connection } from '../homeassistant'
import { type Metadata } from '../thinq'
import { allowExtendedType } from '@/util/casting'
import AABBDevice from './aabb_device'
import { Enum } from '@/util/enum'

// LG wall oven reporting modelName "WLREN6321" (deviceType 301, LG's "NovabasicElec" Signature oven).
//
// It sends 0x40 0xEC status frames: a previous and a current 115-byte record, the current one last.
// Every offset below was read off captures of the physical panel (door, timer and each of the six
// cook modes). The record is much larger than the ranges' 62 bytes and its layout differs from them,
// so the sibling handlers' offsets do not apply. Read-only: the oven's remote start is interlocked.

const CLASS_BYTE = 0x40
const STATUS_RECORD_LENGTH = 115

// The same status query LG's cloud sends the other ovens. This one answers it with a single 0x40 0xEB record.
const STATUS_QUERY = 'f0ed114101000000181a0207080c14191a1e262b30353a00000000000000000000000000'

const DOOR_FLAGS_OFFSET = 11
const DOOR_OPEN_MASK = 0x08
const STATE_OFFSET = 14
const MODE_OFFSET = 15
const SET_TEMPERATURE_OFFSET = 21
// Seconds, minutes, hours: the same order as the other ovens' timer.
const TIMER_SECONDS_OFFSET = 28
const TIMER_MINUTES_OFFSET = 29
const TIMER_HOURS_OFFSET = 30

// The oven goes straight to Cooking for Broil, Warm and Air Fry and to Preheating for the baking modes.
const OVEN_STATES = Enum.of({
    Idle: 0x00,
    Preheating: 0x01,
    Cooking: 0x02,
})
const OVEN_MODES = Enum.of({
    None: 0x00,
    Bake: 0x01,
    'Convection Bake': 0x03,
    'Convection Roast': 0x04,
    Broil: 0x07,
    Warm: 0x08,
    'Air Fry': 0x10,
})

export default class Device extends AABBDevice {
    constructor(HA: Connection, thinq: Thinq2Device, meta: Metadata) {
        super(HA, thinq, false)
        this.setConfig(
            allowExtendedType({
                ...HADevice.config(meta, { name: 'LG Wall Oven' }),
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
                    oven_door: {
                        platform: 'binary_sensor',
                        device_class: 'door',
                        unique_id: '$deviceid-oven_door',
                        state_topic: '$this/oven_door',
                        name: 'Oven Door',
                        payload_on: 'ON',
                        payload_off: 'OFF',
                    },
                    timer: {
                        platform: 'sensor',
                        icon: 'mdi:timer',
                        unique_id: '$deviceid-timer',
                        state_topic: '$this/timer',
                        name: 'Timer',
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
        this.publishProperty('oven_status', this.formatEnum('state', OVEN_STATES, current[STATE_OFFSET]))
        this.publishProperty('oven_mode', this.formatEnum('mode', OVEN_MODES, current[MODE_OFFSET]))

        const setTemperature = current.readUInt16BE(SET_TEMPERATURE_OFFSET)
        // Zero while no cook is programmed and for modes without a setpoint (Broil, Warm)
        this.publishProperty('oven_set_temperature', setTemperature === 0 ? undefined : setTemperature)

        const doorOpen = (current[DOOR_FLAGS_OFFSET] & DOOR_OPEN_MASK) !== 0
        this.publishProperty('oven_door', doorOpen ? 'ON' : 'OFF')

        this.publishProperty(
            'timer',
            [current[TIMER_HOURS_OFFSET], current[TIMER_MINUTES_OFFSET], current[TIMER_SECONDS_OFFSET]]
                .map((v) => String(v).padStart(2, '0'))
                .join(':'),
        )
    }

    // HA rejects any value outside the declared options, so an undecoded byte is published as
    // undefined, which reaches HA as 'None', rather than as a raw number.
    formatEnum(what: string, table: Enum<string>, value: number) {
        const label = table.map(value)
        if (label === undefined) this.log(`undecoded oven ${what}`, value.toString(16))
        return label
    }
}
