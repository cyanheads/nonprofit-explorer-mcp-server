/**
 * @fileoverview Unit and adversarial CPU-scaling tests for the zero-dependency linear-time
 * IRS Form 990 / 990-EZ / 990-PF XML parser.
 * @module tests/services/irs-efile/xml-parser.test
 */

import { describe, expect, it } from 'vitest';
import { decodeXmlEntities, parseEfileXml } from '@/services/irs-efile/xml-parser.js';

describe('decodeXmlEntities', () => {
  it('decodes predefined XML entities and valid decimal/hex numeric references without double-decoding', () => {
    expect(decodeXmlEntities('VP &amp; CHIEF INVESTMENT OFFICER')).toBe(
      'VP & CHIEF INVESTMENT OFFICER',
    );
    expect(decodeXmlEntities('&lt;tag attr=&quot;a&quot;&gt;O&apos;Brien&lt;/tag&gt;')).toBe(
      '<tag attr="a">O\'Brien</tag>',
    );
    expect(decodeXmlEntities('&#38; &#x26; &#X41; &#x1F600;')).toBe('& & A 😀');
    // Must never double-decode
    expect(decodeXmlEntities('&amp;lt;script&amp;gt;')).toBe('&lt;script&gt;');
  });

  it('preserves unknown entities and rejects surrogates, NUL, and out-of-range code points', () => {
    expect(decodeXmlEntities('&customEntity; &#0; &#xD800; &#xDFFF; &#x110000; &#x0B;')).toBe(
      '&customEntity; &#0; &#xD800; &#xDFFF; &#x110000; &#x0B;',
    );
    expect(decodeXmlEntities('plain & unclosed &&&')).toBe('plain & unclosed &&&');
  });
});

describe('parseEfileXml — Form 990', () => {
  it('reads only the member byte range and retains UTF-8 text across entities and CDATA', () => {
    const xml = `<Return><IRS990><Form990PartVIISectionAGrp>
      <PersonNm>Zoë &amp; São <![CDATA[東京]]></PersonNm>
      <OfficerInd>X</OfficerInd>
    </Form990PartVIISectionAGrp></IRS990></Return>`;
    const bytes = new TextEncoder().encode(xml.repeat(3));
    const size = bytes.length / 3;
    const data = parseEfileXml(bytes.subarray(size, 2 * size), '202611269349301391');
    bytes.fill(0);
    expect(data.people).toMatchObject([{ name: 'Zoë & São 東京', roles: ['Officer'] }]);
  });

  it('keeps noncash-only grants, explicit zero and missing cash distinct', () => {
    const xml = `<Return><IRS990></IRS990><IRS990ScheduleI>
      <RecipientTable><CashGrantAmt>0</CashGrantAmt></RecipientTable>
      <RecipientTable><NonCashAssistanceAmt>32</NonCashAssistanceAmt></RecipientTable>
    </IRS990ScheduleI></Return>`;
    const parsed = parseEfileXml(xml, '202611269349301391');
    expect(parsed.grants).toMatchObject([
      { amount: null, noncash_amount: 32 },
      { amount: 0, noncash_amount: null },
    ]);
    expect(parsed.grant_totals.itemized_amount).toBe(32);
  });

  it('keeps compensation separate from contractor and address data', () => {
    const xml = `<Return><IRS990PF>
      <OfficerDirTrstKeyEmplGrp>
        <PersonNm>Trustee</PersonNm><CompensationAmt>0</CompensationAmt>
        <ForeignAddress><PersonNm>Decoy</PersonNm><CountryCd>CA</CountryCd></ForeignAddress>
      </OfficerDirTrstKeyEmplGrp>
      <CompensationOfHghstPdCntrctGrp><PersonNm>Contractor</PersonNm></CompensationOfHghstPdCntrctGrp>
    </IRS990PF></Return>`;
    expect(parseEfileXml(xml, '202613179349103631').people).toMatchObject([
      { name: 'Trustee', pay_from_organization: 0, pay_from_related: null },
    ]);
  });

  it('uses checked positions only and scopes related hours to their Part VII row', () => {
    const xml = `<Return><IRS990>
      <Form990PartVIISectionAGrp>
        <TitleTxt>Director of Nursing</TitleTxt>
        <HighestCompensatedEmployeeInd>X</HighestCompensatedEmployeeInd>
        <OfficerInd>0</OfficerInd><AverageHoursPerWeekRltdOrgRt>0</AverageHoursPerWeekRltdOrgRt>
      </Form990PartVIISectionAGrp>
      <Form990PartVIISectionAGrp>
        <IndividualTrusteeOrDirectorInd>X</IndividualTrusteeOrDirectorInd><OfficerInd>X</OfficerInd>
        <AverageHoursPerWeekRt>0.3</AverageHoursPerWeekRt><AverageHoursPerWeekRltdOrgRt>59.8</AverageHoursPerWeekRltdOrgRt>
      </Form990PartVIISectionAGrp>
      <Form990PartVIISectionAGrp><PersonNm>Trust</PersonNm><InstitutionalTrusteeInd>X</InstitutionalTrusteeInd></Form990PartVIISectionAGrp>
      <Form990PartVIISectionAGrp><KeyEmployeeInd>X</KeyEmployeeInd></Form990PartVIISectionAGrp>
      <Form990PartVIISectionAGrp><FormerOfcrDirectorTrusteeInd>X</FormerOfcrDirectorTrusteeInd></Form990PartVIISectionAGrp>
      <Form990PartVIISectionAGrp><TitleTxt>Officer</TitleTxt><OfficerInd/><USAddress><OfficerInd>X</OfficerInd></USAddress></Form990PartVIISectionAGrp>
    </IRS990></Return>`;
    expect(parseEfileXml(xml, '202611269349301391').people).toMatchObject([
      { roles: ['Highest compensated employee'], hours_per_week_related: 0 },
      {
        roles: ['Individual trustee or director', 'Officer'],
        hours_per_week: 0.3,
        hours_per_week_related: 59.8,
      },
      { roles: ['Institutional trustee'], hours_per_week_related: null },
      { roles: ['Key employee'] },
      { roles: ['Former'] },
      { roles: null },
    ]);
  });

  it('parses header, functional expenses, ratio, people (person + business name), and Schedule I grants', () => {
    const xml = `\uFEFF<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE Return [<!ENTITY evil "EXPANDED">]>
<Return xmlns="http://www.irs.gov/efile" returnVersion="2024v5.5">
  <ReturnHeader>
    <TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt>
    <ReturnTypeCd>990</ReturnTypeCd>
  </ReturnHeader>
  <ReturnData>
    <IRS990 documentId="IRS990">
      <Form990PartVIISectionAGrp>
        <PersonNm>MARYANA ISKANDER</PersonNm>
        <TitleTxt>CHIEF EXECUTIVE OFFICER &amp; PRESIDENT</TitleTxt>
        <AverageHoursPerWeekRt>40.00</AverageHoursPerWeekRt>
        <ReportableCompFromOrgAmt>530923</ReportableCompFromOrgAmt>
        <ReportableCompFromRltdOrgAmt>0</ReportableCompFromRltdOrgAmt>
        <OtherCompensationAmt>22437</OtherCompensationAmt>
        <USAddress>
          <AddressLine1Txt>123 SECRET STREET</AddressLine1Txt>
          <CityNm>SAN FRANCISCO</CityNm>
          <StateAbbreviationCd>CA</StateAbbreviationCd>
          <ZIPCd>94105</ZIPCd>
        </USAddress>
      </Form990PartVIISectionAGrp>
      <Form990PartVIISectionAGrp>
        <BusinessName>
          <BusinessNameLine1Txt>NORTHERN TRUST</BusinessNameLine1Txt>
          <BusinessNameLine2Txt>INSTITUTIONAL TRUSTEE</BusinessNameLine2Txt>
        </BusinessName>
        <TitleTxt><![CDATA[CORPORATE TRUSTEE &amp; CUSTODIAN]]></TitleTxt>
        <ReportableCompFromOrgAmt>15000</ReportableCompFromOrgAmt>
      </Form990PartVIISectionAGrp>
      <GrantsToDomesticOrgsGrp>
        <TotalAmt>4516868</TotalAmt>
      </GrantsToDomesticOrgsGrp>
      <GrantsToDomesticIndividualsGrp>
        <TotalAmt>136379</TotalAmt>
      </GrantsToDomesticIndividualsGrp>
      <ForeignGrantsGrp>
        <TotalAmt>24368329</TotalAmt>
      </ForeignGrantsGrp>
      <TotalFunctionalExpensesGrp>
        <TotalAmt>189748442</TotalAmt>
        <ProgramServicesAmt>146283034</ProgramServicesAmt>
        <ManagementAndGeneralAmt>21645032</ManagementAndGeneralAmt>
        <FundraisingAmt>21820376</FundraisingAmt>
      </TotalFunctionalExpensesGrp>
    </IRS990>
    <IRS990ScheduleI>
      <RecipientTable>
        <RecipientBusinessName>
          <BusinessNameLine1Txt>FIRST SMALL ORG</BusinessNameLine1Txt>
        </RecipientBusinessName>
        <USAddress>
          <AddressLine1Txt>900 SECRET AVE</AddressLine1Txt>
          <CityNm>BOSTON</CityNm>
          <StateAbbreviationCd>MA</StateAbbreviationCd>
          <ZIPCd>02114</ZIPCd>
        </USAddress>
        <RecipientEIN>041564655</RecipientEIN>
        <CashGrantAmt>100000</CashGrantAmt>
        <NonCashAssistanceAmt>50000</NonCashAssistanceAmt>
        <PurposeOfGrantTxt>RSRCH &amp; &evil; AWARD</PurposeOfGrantTxt>
      </RecipientTable>
      <RecipientTable>
        <RecipientBusinessName>
          <BusinessNameLine1Txt>SECOND TIED ORG</BusinessNameLine1Txt>
        </RecipientBusinessName>
        <ForeignAddress>
          <AddressLine1Txt>998 PRIVATE RD</AddressLine1Txt>
          <CityNm>SAN JUAN</CityNm>
          <ProvinceOrStateNm>PR</ProvinceOrStateNm>
          <CountryCd>RQ</CountryCd>
          <ForeignPostalCd>00927</ForeignPostalCd>
        </ForeignAddress>
        <CashGrantAmt>150000</CashGrantAmt>
        <PurposeOfGrantTxt>PUBLIC HEALTH</PurposeOfGrantTxt>
      </RecipientTable>
      <RecipientTable>
        <RecipientBusinessName>
          <BusinessNameLine1Txt>LARGEST GRANT</BusinessNameLine1Txt>
          <BusinessNameLine2Txt>PART TWO</BusinessNameLine2Txt>
        </RecipientBusinessName>
        <USAddress>
          <CityNm>NEW YORK</CityNm>
          <StateAbbreviationCd>NY</StateAbbreviationCd>
        </USAddress>
        <CashGrantAmt>500000</CashGrantAmt>
      </RecipientTable>
    </IRS990ScheduleI>
  </ReturnData>
</Return>`;

    const result = parseEfileXml(xml, '202611339349306831');

    expect(result.object_id).toBe('202611339349306831');
    expect(result.tax_period_end).toBe('2025-06-30');
    expect(result.form_type).toBe('990');
    expect(result.functional_expenses).toEqual({
      fundraising: 21820376,
      management_and_general: 21645032,
      program_services: 146283034,
      total: 189748442,
    });
    expect(result.program_expense_ratio).toBe(0.771);

    expect(result.people).toEqual([
      {
        hours_per_week: 40,
        hours_per_week_related: null,
        roles: null,
        name: 'MARYANA ISKANDER',
        other_compensation: 22437,
        pay_from_organization: 530923,
        pay_from_related: 0,
        title: 'CHIEF EXECUTIVE OFFICER & PRESIDENT',
      },
      {
        hours_per_week: null,
        hours_per_week_related: null,
        roles: null,
        name: 'NORTHERN TRUST INSTITUTIONAL TRUSTEE',
        other_compensation: null,
        pay_from_organization: 15000,
        pay_from_related: null,
        title: 'CORPORATE TRUSTEE &amp; CUSTODIAN', // CDATA stays literal
      },
    ]);

    expect(result.grant_totals).toEqual({
      domestic_individual_grants_reported: 136379,
      domestic_individual_itemized: 0,
      foreign_itemized: 0,
      foreign_grants_reported: 24368329,
      itemized_amount: 800000,
      reported_amount: 4516868,
    });

    // Sorted descending by cash + noncash; tie (150k vs 150k) preserves XML order.
    expect(result.grants).toEqual([
      {
        amount: 500000,
        source: 'Form 990 Schedule I Part II',
        region: null,
        recipient_count: null,
        noncash_description: null,
        noncash_valuation: null,
        city: 'NEW YORK',
        country: 'US',
        noncash_amount: null,
        purpose: null,
        recipient: 'LARGEST GRANT PART TWO',
        recipient_ein: null,
        state: 'NY',
      },
      {
        amount: 100000,
        source: 'Form 990 Schedule I Part II',
        region: null,
        recipient_count: null,
        noncash_description: null,
        noncash_valuation: null,
        city: 'BOSTON',
        country: 'US',
        noncash_amount: 50000,
        purpose: 'RSRCH & &evil; AWARD', // DTD entity NOT expanded
        recipient: 'FIRST SMALL ORG',
        recipient_ein: '04-1564655', // Leading zero preserved
        state: 'MA',
      },
      {
        amount: 150000,
        source: 'Form 990 Schedule I Part II',
        region: null,
        recipient_count: null,
        noncash_description: null,
        noncash_valuation: null,
        city: 'SAN JUAN',
        country: 'RQ',
        noncash_amount: null,
        purpose: 'PUBLIC HEALTH',
        recipient: 'SECOND TIED ORG',
        recipient_ein: null, // Omitted on governmental unit
        state: 'PR',
      },
    ]);

    // Privacy invariant: no street addresses or postal codes anywhere in output.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('SECRET');
    expect(serialized).not.toContain('PRIVATE');
    expect(serialized).not.toContain('94105');
    expect(serialized).not.toContain('02114');
    expect(serialized).not.toContain('00927');
  });

  it('preserves omitted functional expense children as null, handles total <= 0, and sets itemized_amount 0 on 990 without Schedule I rows', () => {
    const xml = `<Return>
      <ReturnHeader><ReturnTypeCd>990</ReturnTypeCd><TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt></ReturnHeader>
      <ReturnData>
        <IRS990>
          <GrantsToDomesticIndividualsGrp><TotalAmt>236024647</TotalAmt></GrantsToDomesticIndividualsGrp>
          <ForeignGrantsGrp><TotalAmt>27456568</TotalAmt></ForeignGrantsGrp>
          <TotalFunctionalExpensesGrp>
            <TotalAmt>0</TotalAmt>
            <ProgramServicesAmt>100</ProgramServicesAmt>
          </TotalFunctionalExpensesGrp>
        </IRS990>
      </ReturnData>
    </Return>`;

    const parsed = parseEfileXml(xml, '202640829349300109');
    expect(parsed.functional_expenses).toEqual({
      fundraising: null,
      management_and_general: null,
      program_services: 100,
      total: 0,
    });
    expect(parsed.program_expense_ratio).toBeNull();
    expect(parsed.grants).toEqual([]);
    expect(parsed.grant_totals).toEqual({
      domestic_individual_grants_reported: 236024647,
      domestic_individual_itemized: 0,
      foreign_itemized: 0,
      foreign_grants_reported: 27456568,
      itemized_amount: 0,
      reported_amount: null,
    });
  });
});

describe('parseEfileXml — Form 990-EZ & Form 990-PF', () => {
  it('parses Form 990-EZ with null functional expenses, null pay_from_related, and summed other_compensation', () => {
    const xml = `<Return>
      <ReturnHeader><ReturnTypeCd>990EZ</ReturnTypeCd><TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt></ReturnHeader>
      <ReturnData>
        <IRS990EZ>
          <OfficerDirectorTrusteeEmplGrp>
            <PersonNm>ALICE BOTH</PersonNm>
            <TitleTxt>DIRECTOR</TitleTxt>
            <AverageHrsPerWkDevotedToPosRt>12.5</AverageHrsPerWkDevotedToPosRt>
            <CompensationAmt>40000</CompensationAmt>
            <EmployeeBenefitProgramAmt>3000</EmployeeBenefitProgramAmt>
            <ExpenseAccountOtherAllwncAmt>1500</ExpenseAccountOtherAllwncAmt>
          </OfficerDirectorTrusteeEmplGrp>
          <OfficerDirectorTrusteeEmplGrp>
            <PersonNm>BOB BENEFIT ONLY</PersonNm>
            <EmployeeBenefitProgramAmt>500</EmployeeBenefitProgramAmt>
          </OfficerDirectorTrusteeEmplGrp>
          <OfficerDirectorTrusteeEmplGrp>
            <PersonNm>CAROL NONE</PersonNm>
            <CompensationAmt>0</CompensationAmt>
          </OfficerDirectorTrusteeEmplGrp>
        </IRS990EZ>
      </ReturnData>
    </Return>`;

    const parsed = parseEfileXml(xml, '202621869349200002');
    expect(parsed.form_type).toBe('990-EZ');
    expect(parsed.functional_expenses).toBeNull();
    expect(parsed.program_expense_ratio).toBeNull();
    expect(parsed.grant_totals).toEqual({
      domestic_individual_grants_reported: null,
      foreign_grants_reported: null,
      foreign_itemized: null,
      domestic_individual_itemized: null,
      itemized_amount: null,
      reported_amount: null,
    });
    expect(parsed.grants).toEqual([]);
    expect(parsed.people).toEqual([
      {
        hours_per_week: 12.5,
        hours_per_week_related: null,
        roles: null,
        name: 'ALICE BOTH',
        other_compensation: 4500,
        pay_from_organization: 40000,
        pay_from_related: null,
        title: 'DIRECTOR',
      },
      {
        hours_per_week: null,
        hours_per_week_related: null,
        roles: null,
        name: 'BOB BENEFIT ONLY',
        other_compensation: 500,
        pay_from_organization: null,
        pay_from_related: null,
        title: null,
      },
      {
        hours_per_week: null,
        hours_per_week_related: null,
        roles: null,
        name: 'CAROL NONE',
        other_compensation: null,
        pay_from_organization: 0,
        pay_from_related: null,
        title: null,
      },
    ]);
  });

  it.each([0, 133275])('reads 990-EZ line 10 as %i without itemizing Schedule O', (amount) => {
    const xml = `<Return><ReturnHeader><ReturnTypeCd>990EZ</ReturnTypeCd></ReturnHeader>
      <IRS990EZ><GrantsAndSimilarAmountsPaidAmt>${amount}</GrantsAndSimilarAmountsPaidAmt></IRS990EZ>
      <IRS990ScheduleO><GrantsAndSimilarAmountsPaidAmt>999</GrantsAndSimilarAmountsPaidAmt></IRS990ScheduleO></Return>`;
    const filing = parseEfileXml(xml, '202611269349201811');
    expect(filing.grant_totals).toMatchObject({ reported_amount: amount, itemized_amount: null });
    expect(filing.grants).toEqual([]);
  });

  it('separates grant schedules, preserves ties and keeps partial amounts unknown', () => {
    const xml = `<Return><IRS990/><IRS990ScheduleF>
      <AccountActivitiesOutsideUSGrp><RegionTotalExpendituresAmt>888</RegionTotalExpendituresAmt></AccountActivitiesOutsideUSGrp>
      <GrantsToOrgOutsideUSGrp><CashGrantAmt>20</CashGrantAmt><PurposeOfGrantTxt>Research</PurposeOfGrantTxt></GrantsToOrgOutsideUSGrp>
      <ForeignIndividualsGrantsGrp><RegionTxt>South America</RegionTxt><RecipientCnt>25</RecipientCnt>
        <TypeOfAssistanceTxt>Scholarship</TypeOfAssistanceTxt><NonCashAssistanceAmt>20</NonCashAssistanceAmt>
        <DescriptionOfNonCashAsstTxt>Reduced tuition</DescriptionOfNonCashAsstTxt>
        <ValuationMethodUsedDesc>Book value</ValuationMethodUsedDesc></ForeignIndividualsGrantsGrp>
    </IRS990ScheduleF><IRS990ScheduleI>
      <GrantsOtherAsstToIndivInUSGrp><GrantTypeTxt>Food</GrantTypeTxt><NonCashAssistanceDesc>Meals</NonCashAssistanceDesc></GrantsOtherAsstToIndivInUSGrp>
      <RecipientTable><CashGrantAmt>5</CashGrantAmt></RecipientTable>
      <RecipientTable><PurposeOfGrantTxt>Unknown amount</PurposeOfGrantTxt></RecipientTable>
    </IRS990ScheduleI></Return>`;
    const parsed = parseEfileXml(xml, '202611339349306831');
    expect(parsed.grants).toMatchObject([
      { source: 'Form 990 Schedule F Part II', amount: 20, purpose: 'Research', region: null },
      {
        source: 'Form 990 Schedule F Part III',
        region: 'South America',
        recipient_count: 25,
        purpose: 'Scholarship',
        noncash_description: 'Reduced tuition',
        noncash_valuation: 'Book value',
        amount: null,
        noncash_amount: 20,
      },
      { source: 'Form 990 Schedule I Part II', amount: 5 },
      {
        source: 'Form 990 Schedule I Part III',
        recipient_count: null,
        purpose: 'Food',
        noncash_description: 'Meals',
        amount: null,
        noncash_amount: null,
      },
      { source: 'Form 990 Schedule I Part II', purpose: 'Unknown amount' },
    ]);
    expect(parsed.grant_totals.itemized_amount).toBeNull();
  });

  it('parses Form 990-PF coarse grant locations, strips officer addresses, and excludes future-approved grants', () => {
    const xml = `<Return>
      <ReturnHeader><ReturnTypeCd>990PF</ReturnTypeCd><TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt></ReturnHeader>
      <ReturnData>
        <IRS990PF>
          <OfficerDirTrstKeyEmplInfoGrp>
            <OfficerDirTrstKeyEmplGrp>
              <PersonNm>ERIC DOPPSTADT</PersonNm>
              <USAddress>
                <AddressLine1Txt>320 EAST 43RD STREET</AddressLine1Txt>
                <CityNm>NEW YORK</CityNm>
                <StateAbbreviationCd>NY</StateAbbreviationCd>
                <ZIPCd>10017</ZIPCd>
              </USAddress>
              <TitleTxt>VP &amp; CHIEF INVESTMENT OFFICER</TitleTxt>
              <AverageHrsPerWkDevotedToPosRt>45.00</AverageHrsPerWkDevotedToPosRt>
              <CompensationAmt>4794310</CompensationAmt>
              <EmployeeBenefitProgramAmt>129337</EmployeeBenefitProgramAmt>
              <ExpenseAccountOtherAllwncAmt>0</ExpenseAccountOtherAllwncAmt>
            </OfficerDirTrstKeyEmplGrp>
          </OfficerDirTrstKeyEmplInfoGrp>
          <SupplementaryInformationGrp>
            <ApplicationSubmissionInfoGrp>
              <RecipientPersonNm>SHOULD BE IGNORED</RecipientPersonNm>
            </ApplicationSubmissionInfoGrp>
            <GrantOrContributionPdDurYrGrp>
              <RecipientPersonNm>JANE INDIVIDUAL</RecipientPersonNm>
              <RecipientUSAddress>
                <AddressLine1Txt>99 HOME LANE</AddressLine1Txt>
                <CityNm>SEATTLE</CityNm>
                <StateAbbreviationCd>WA</StateAbbreviationCd>
                <ZIPCd>98101</ZIPCd>
              </RecipientUSAddress>
              <GrantOrContributionPurposeTxt>FELLOWSHIP</GrantOrContributionPurposeTxt>
              <Amt>25000</Amt>
            </GrantOrContributionPdDurYrGrp>
            <GrantOrContributionPdDurYrGrp>
              <RecipientBusinessName>
                <BusinessNameLine1Txt>GAVI ALLIANCE</BusinessNameLine1Txt>
              </RecipientBusinessName>
              <RecipientForeignAddress>
                <AddressLine1Txt>CHEMIN DU POMMIER 40</AddressLine1Txt>
                <CityNm>GENEVA</CityNm>
                <CountryCd>SZ</CountryCd>
                <ForeignPostalCd>1218</ForeignPostalCd>
              </RecipientForeignAddress>
              <GrantOrContributionPurposeTxt>VACCINE DELIVERY</GrantOrContributionPurposeTxt>
              <Amt>329500000</Amt>
            </GrantOrContributionPdDurYrGrp>
            <TotalGrantOrContriPdDurYrAmt>329525000</TotalGrantOrContriPdDurYrAmt>
            <GrantOrContriApprvForFutGrp>
              <RecipientBusinessName>
                <BusinessNameLine1Txt>FUTURE EXCLUDED ORG</BusinessNameLine1Txt>
              </RecipientBusinessName>
              <Amt>999999999</Amt>
            </GrantOrContriApprvForFutGrp>
            <TotalGrantOrContriApprvFutAmt>999999999</TotalGrantOrContriApprvFutAmt>
          </SupplementaryInformationGrp>
        </IRS990PF>
      </ReturnData>
    </Return>`;

    const parsed = parseEfileXml(xml, '202613179349103631');
    expect(parsed.form_type).toBe('990-PF');
    expect(parsed.functional_expenses).toBeNull();
    expect(parsed.program_expense_ratio).toBeNull();
    expect(parsed.people).toEqual([
      {
        hours_per_week: 45,
        hours_per_week_related: null,
        roles: null,
        name: 'ERIC DOPPSTADT',
        other_compensation: 129337,
        pay_from_organization: 4794310,
        pay_from_related: null,
        title: 'VP & CHIEF INVESTMENT OFFICER',
      },
    ]);
    expect(parsed.grant_totals).toEqual({
      domestic_individual_grants_reported: null,
      foreign_grants_reported: null,
      foreign_itemized: null,
      domestic_individual_itemized: null,
      itemized_amount: 329525000,
      reported_amount: 329525000,
    });
    expect(parsed.grants).toEqual([
      {
        amount: 329500000,
        source: 'Form 990-PF grants paid',
        region: null,
        recipient_count: null,
        noncash_description: null,
        noncash_valuation: null,
        city: 'GENEVA',
        country: 'SZ',
        noncash_amount: null,
        purpose: 'VACCINE DELIVERY',
        recipient: 'GAVI ALLIANCE',
        recipient_ein: null,
        state: null,
      },
      {
        amount: 25000,
        source: 'Form 990-PF grants paid',
        region: null,
        recipient_count: null,
        noncash_description: null,
        noncash_valuation: null,
        city: 'SEATTLE',
        country: 'US',
        noncash_amount: null,
        purpose: 'FELLOWSHIP',
        recipient: 'JANE INDIVIDUAL',
        recipient_ein: null,
        state: 'WA',
      },
    ]);

    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain('FUTURE EXCLUDED');
    expect(serialized).not.toContain('SHOULD BE IGNORED');
    expect(serialized).not.toContain('HOME LANE');
    expect(serialized).not.toContain('98101');
    expect(serialized).not.toContain('320 EAST 43RD');
    expect(serialized).not.toContain('CHEMIN DU POMMIER');
  });

  it('preserves unknown ReturnTypeCd verbatim and handles namespace prefixes', () => {
    const xml =
      '<irs:Return><irs:ReturnHeader><irs:ReturnTypeCd>990T</irs:ReturnTypeCd><irs:TaxPeriodEndDt>2025-12-31</irs:TaxPeriodEndDt></irs:ReturnHeader></irs:Return>';
    const parsed = parseEfileXml(xml, '202611339349306831');
    expect(parsed.form_type).toBe('990T');
    expect(parsed.tax_period_end).toBe('2025-12-31');
    expect(parsed.grant_totals.itemized_amount).toBeNull();
  });

  it('recovers container depth when an unclosed leaf tag is followed by the enclosing person close tag', () => {
    const xml = `<Return>
      <ReturnHeader><ReturnTypeCd>990</ReturnTypeCd><TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt></ReturnHeader>
      <ReturnData>
        <IRS990>
          <Form990PartVIISectionAGrp>
            <PersonNm>FIRST OFFICER</PersonNm>
            <TitleTxt>UNCLOSED TITLE
          </Form990PartVIISectionAGrp>
          <Form990PartVIISectionAGrp>
            <PersonNm>SECOND OFFICER</PersonNm>
            <TitleTxt>CFO</TitleTxt>
            <ReportableCompFromOrgAmt>225000</ReportableCompFromOrgAmt>
          </Form990PartVIISectionAGrp>
        </IRS990>
      </ReturnData>
    </Return>`;
    const parsed = parseEfileXml(xml, '202611339349306831');
    expect(parsed.people).toEqual([
      {
        hours_per_week: null,
        hours_per_week_related: null,
        roles: null,
        name: 'FIRST OFFICER',
        other_compensation: null,
        pay_from_organization: null,
        pay_from_related: null,
        title: null,
      },
      {
        hours_per_week: null,
        hours_per_week_related: null,
        roles: null,
        name: 'SECOND OFFICER',
        other_compensation: null,
        pay_from_organization: 225000,
        pay_from_related: null,
        title: 'CFO',
      },
    ]);
  });
});

describe('parseEfileXml — linear-time CPU scaling (anti-ReDoS / anti-quadratic)', () => {
  /** Measure thread CPU time in microseconds (falls back to process.cpuUsage if unavailable). */
  function threadCpuMicros(): number {
    const proc = process as unknown as {
      threadCpuUsage?: () => { system: number; user: number };
    };
    const usage =
      typeof proc.threadCpuUsage === 'function' ? proc.threadCpuUsage() : process.cpuUsage();
    return usage.user + usage.system;
  }

  /**
   * Run `fn(n)` across a 64x input growth (5,000 -> 320,000 by doubling) and verify that
   * `min(largest samples) / max(baseline samples)` stays far below 256 (quadratic = 4096x).
   */
  function assertLinearGrowth(label: string, buildInput: (n: number) => string): void {
    const sizes = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
    const samplesPerSize = 3;

    // Warm up JIT on baseline size.
    parseEfileXml(buildInput(5_000), '202611339349306831');

    let slowestBaseline = 1;
    let fastestLargest = Number.POSITIVE_INFINITY;

    for (const n of sizes) {
      const input = buildInput(n);
      const runs: number[] = [];
      for (let s = 0; s < samplesPerSize; s++) {
        const before = threadCpuMicros();
        parseEfileXml(input, '202611339349306831');
        const elapsed = Math.max(1, threadCpuMicros() - before);
        runs.push(elapsed);
      }
      if (n === 5_000) {
        slowestBaseline = Math.max(...runs, 1);
      }
      if (n === 320_000) {
        fastestLargest = Math.min(...runs);
      }
    }

    const ratio = fastestLargest / slowestBaseline;
    expect(ratio, `${label} 64x CPU ratio=${ratio.toFixed(1)}`).toBeLessThan(256);
  }

  it('scales linearly across 64x span for repeated unclosed openers, nested tags, entities, and line-break shapes', () => {
    assertLinearGrowth('repeated-unclosed-openers', (n) => '<IRS990 '.repeat(n));
    assertLinearGrowth('repeated-unclosed-comments', (n) => '<!-- '.repeat(n));
    assertLinearGrowth('repeated-unclosed-cdata', (n) => '<![CDATA['.repeat(n));
    assertLinearGrowth('nested-tags', (n) => `${'<IRS990>'.repeat(n)}${'</IRS990>'.repeat(n)}`);
    assertLinearGrowth(
      'repeated-ampersands-in-leaf',
      (n) =>
        `<Return><ReturnHeader><ReturnTypeCd>${'&'.repeat(n)}</ReturnTypeCd></ReturnHeader></Return>`,
    );
    assertLinearGrowth('line-break-section-shape', (n) => `${'§1 x'.repeat(n)}\ny`);
    assertLinearGrowth('line-break-crlf-shape', (n) => '  \r\n'.repeat(n));
  }, 0);
});
