// Part 5 of 8 of personReadsDb.suite.ts; split because one file runs serially (support/testPartition.ts).
import { partitionTests } from "./support/testPartition.js";
import { definePersonReadsDbSuite, PERSON_READS_DB_ROUTES } from "./personReadsDb.suite.js";

definePersonReadsDbSuite(import.meta.filename, partitionTests(4, 8, PERSON_READS_DB_ROUTES));
