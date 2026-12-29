// probe-cmd.mts — verify commandButton parsing.
import { parseIni } from '../src/lib/iniParser';

const INI = `[UserDefined]
dialog = stm32cmd, "STM32 Cmds", yAxis
\tcommandButton = "Reboot to system", cmdstm32reboot
\tdisplayOnlyField = !"Fan Pin", fanPin, {fanEnable}
\tslider = "Boost", boostLimit
`;
const def = parseIni(INI);
const c = def.dialogs.get('stm32cmd')?.components ?? [];
console.log('dialog components:', c.length);
for (const comp of c) console.log(' -', comp.type, 'label=', JSON.stringify(comp.label), 'text=', JSON.stringify(comp.text), 'name=', JSON.stringify(comp.name), 'readOnly=', comp.readOnly);
