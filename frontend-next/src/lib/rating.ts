export type RatingCategory = 'Excellent' | 'Good' | 'Need Improvement';

export interface RatingPresentation {
    category: RatingCategory;
    badgeClass: string;
    scoreClass: string;
    progressClass: string;
    color: string;
}

const RATING_PRESENTATION: Record<RatingCategory, Omit<RatingPresentation, 'category'>> = {
    Excellent: {
        badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-100',
        scoreClass: 'bg-emerald-50 text-emerald-600 border-emerald-200',
        progressClass: 'bg-emerald-400',
        color: '#059669',
    },
    Good: {
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-100',
        scoreClass: 'bg-blue-50 text-blue-600 border-blue-200',
        progressClass: 'bg-blue-400',
        color: '#2563eb',
    },
    'Need Improvement': {
        badgeClass: 'bg-rose-50 text-rose-700 border-rose-100',
        scoreClass: 'bg-rose-50 text-rose-600 border-rose-200',
        progressClass: 'bg-rose-400',
        color: '#dc2626',
    },
};

/** Uses the same score bands as the backend's overall rating rule. */
export function getRatingPresentation(score: number): RatingPresentation {
    const category: RatingCategory = score >= 4
        ? 'Excellent'
        : score >= 2.5
            ? 'Good'
            : 'Need Improvement';

    return { category, ...RATING_PRESENTATION[category] };
}
