// input { op: 'placeholdersIn' | 'scan' | 'missing' | 'substitute', text?, definition?, objective?, params? }
//   ->  { result }
import { placeholdersIn, scan, missing, substitute } from '../../../params.js';

export async function run({ op, text, definition = { nodes: [] }, objective = '', params = {} }) {
  switch (op) {
    case 'placeholdersIn': return { result: placeholdersIn(text) };
    case 'scan': return { result: scan(definition, objective) };
    case 'missing': return { result: missing(definition, objective, params) };
    case 'substitute': return { result: substitute(text, params) };
    default: return { error: `unknown params op '${op}'` };
  }
}
