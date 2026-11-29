export const ACADEMIC_SESSION_PERIODS = ['Jan-Jun', 'Jul-Dec'] as const;
export type AcademicSessionPeriod = typeof ACADEMIC_SESSION_PERIODS[number];

export function buildAcademicSession(period: AcademicSessionPeriod | '', year: string): string {
    return period && /^\d{4}$/.test(year) ? `${period} ${year}` : '';
}

export function parseAcademicSession(value: string): { period: AcademicSessionPeriod | ''; year: string } {
    const match = value.trim().match(/^(Jan-Jun|Jul-Dec)\s+(\d{4})$/i);
    if (!match) {
        return { period: '', year: value.match(/(\d{4})\s*$/)?.[1] ?? '' };
    }
    const period = match[1].toLowerCase() === 'jan-jun' ? 'Jan-Jun' : 'Jul-Dec';
    return { period, year: match[2] };
}

export function getAcademicYearOptions(): string[] {
    const currentYear = new Date().getFullYear();
    return Array.from({ length: 36 }, (_, index) => String(currentYear - 25 + index));
}

export function getDefaultAcademicSession(date = new Date()): string {
    const period: AcademicSessionPeriod = date.getMonth() < 6 ? 'Jan-Jun' : 'Jul-Dec';
    return `${period} ${date.getFullYear()}`;
}
