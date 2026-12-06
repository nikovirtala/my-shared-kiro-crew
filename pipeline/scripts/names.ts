#!/usr/bin/env node
/**
 * Prints what scripts/pipeline.sh needs from names.ts, so the script repeats none of it: the Region (src/main.ts's
 * REGION), the pipeline stack's name and the settings' SSM prefix, space-separated on one line.
 */
import { PIPELINE_STACK_NAME, REGION, SETTINGS_PREFIX } from "../src/names.ts";

console.log(`${REGION} ${PIPELINE_STACK_NAME} ${SETTINGS_PREFIX}`);
