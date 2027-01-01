/**
 * @fileoverview Map one IRS compensation table row using its table's columns.
 * @module services/irs-efile/compensation-row
 */

import { COMPENSATION_ROLES, type EfilePerson } from './types.js';
import { joinBusinessName, parseNumericField } from './xml-fields.js';

type Group =
  | 'Form990PartVIISectionAGrp'
  | 'OfficerDirectorTrusteeEmplGrp'
  | 'OfficerDirTrstKeyEmplGrp'
  | 'CompensationHighestPaidEmplGrp';

const checkboxes = Object.entries(COMPENSATION_ROLES);

/** Only the 990 has role checkboxes. A title alone cannot establish a position. */
export class CompensationRow {
  readonly group: Group;
  readonly fields = new Map<string, string>();

  constructor(group: Group) {
    this.group = group;
  }

  /** Read fields within this group only. The employee tables use different benefit columns. */
  finish(): EfilePerson {
    const { fields, group } = this;
    const number = (tag: string) => parseNumericField(fields.get(tag) ?? null);
    const partVII = group === 'Form990PartVIISectionAGrp';
    const employee = group === 'CompensationHighestPaidEmplGrp';
    const roles = partVII
      ? checkboxes.filter(([tag]) => fields.get(tag) === 'X').map(([, role]) => role)
      : employee
        ? [COMPENSATION_ROLES.HighestCompensatedEmployeeInd]
        : null;
    const benefits = number(employee ? 'EmployeeBenefitsAmt' : 'EmployeeBenefitProgramAmt');
    const expenses = number(employee ? 'ExpenseAccountAmt' : 'ExpenseAccountOtherAllwncAmt');
    return {
      hours_per_week: partVII
        ? number('AverageHoursPerWeekRt')
        : (number('AverageHrsPerWkDevotedToPosRt') ??
          (employee ? number('AverageHoursPerWeekRt') : null)),
      hours_per_week_related: partVII ? number('AverageHoursPerWeekRltdOrgRt') : null,
      name:
        fields.get('PersonNm') ??
        joinBusinessName(
          fields.get('BusinessNameLine1Txt') ?? null,
          fields.get('BusinessNameLine2Txt') ?? null,
        ),
      other_compensation: partVII
        ? number('OtherCompensationAmt')
        : benefits === null && expenses === null
          ? null
          : (benefits ?? 0) + (expenses ?? 0),
      pay_from_organization: number(partVII ? 'ReportableCompFromOrgAmt' : 'CompensationAmt'),
      pay_from_related: partVII ? number('ReportableCompFromRltdOrgAmt') : null,
      roles: roles?.length ? roles : null,
      title: fields.get('TitleTxt') ?? null,
    };
  }
}
