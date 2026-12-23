import 'dotenv/config';
import postgres from '@prisma/orm-postgres/runtime';
import { contract } from './contract.ts';
export { contract };

export const db = postgres({
  contract,
  url: process.env['DATABASE_URL']!,
});
