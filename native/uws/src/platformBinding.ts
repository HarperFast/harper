import { locatePlatformBinding } from './loadBinding.ts';
import { dirname } from 'node:path';

module.exports = require(locatePlatformBinding(dirname(__dirname)));
