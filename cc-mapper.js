/**
 * Translates a controller's knobs and faders into the CC numbers of the instrument they reach. It knows no device:
 * which function a controller's CC has comes from the controller's profile (`ccFunctions`, controller_profiles/), and
 * which CC that function has on an instrument from the instrument's configuration (`map.ccFunctions`).
 */
export class CCMapper {
    /**
     * @param {(input: string, cc: number) => string|null} functionOf - e.g. 'cutoff' for that knob of the controller
     * @param {(output: string, name: string) => number|null} ccFor - the instrument's CC of that function
     */
    constructor({ functionOf = () => null, ccFor = () => null } = {}) {
        this.functionOf = functionOf;
        this.ccFor = ccFor;
        this.userMappings = new Map();   // routeId -> { controllerCC: targetCC }
    }

    /** A mapping of one route, which comes before the functions. */
    addUserMapping(routeId, controllerCC, targetCC) {
        this.userMappings.set(routeId, { ...this.userMappings.get(routeId), [controllerCC]: targetCC });
    }

    /** Puts the target's CC number into the message (its bytes are changed in place) and returns it. */
    transformCC(message, inputDeviceName, outputDeviceName, routeId) {
        if (!(message?.bytes instanceof Uint8Array)) {
            console.warn('[CC-MAPPER] Invalid message passed to transformCC');
            return message;
        }
        const cc = message.bytes[1];
        if (cc === undefined || cc > 127) return message;
        const name = this.functionOf(inputDeviceName, cc);
        const target = this.userMappings.get(routeId)?.[cc] ?? (name ? this.ccFor(outputDeviceName, name) : null);
        if (Number.isInteger(target)) message.bytes[1] = target;
        return message;
    }
}
