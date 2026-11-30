"use client"
import React, { useState, useEffect, useRef } from 'react';
import {
    PieChart, Pie, Cell, ResponsiveContainer, Legend, Tooltip,
    BarChart, Bar, XAxis, YAxis, CartesianGrid,
    Radar, RadarChart, PolarGrid, PolarAngleAxis, PolarRadiusAxis
} from 'recharts';
import { apiFetch } from '@/lib/api';
import { FEEDBACK_QUESTIONS } from '@/app/dashboard/feedbackQuestions';
import {
    TrendingUp, Users, Award, AlertCircle,
    Search, Download, Filter, RefreshCw, X, ChevronRight, ChevronDown,
    Star, MessageSquare, BookOpen, Clock, Target, Activity, FileDown, FileText, ExternalLink
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { getRatingPresentation } from '@/lib/rating';
import { motion, AnimatePresence } from 'framer-motion';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import DateRangeSelector from './DateRangeSelector';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select';
import {
    ACADEMIC_SESSION_PERIODS,
    AcademicSessionPeriod,
    buildAcademicSession,
    getAcademicYearOptions,
    getDefaultAcademicSession,
    parseAcademicSession,
} from '@/lib/academicSession';

interface SubjectPerformanceStat {
    subject_code: string;
    subject_name: string;
    average_rating: number;
    response_count: number;
    category: string;
    std_deviation: number | null;
    rating_consistency: string;
    consistency_threshold: number;
    minimum_responses: number;
    category_explanation: string;
    question_stats: Record<string, number>;
}

interface SubjectWithoutFeedbackStat {
    allocation_id: number;
    subject_code: string;
    subject_name: string;
    branch: string;
    year: number;
    semester: number;
    section: number;
    academic_session: string;
    teacher_id: string;
    teacher_name: string;
    response_count: number;
}

interface SubjectWithInsufficientFeedbackStat extends SubjectWithoutFeedbackStat {
    response_count: number;
    minimum_responses: number;
}

interface TeacherStat {
    teacher_id: string;
    full_name: string;
    average_rating: number | null;
    response_count: number;
    category: string;
    std_deviation?: number;
    rating_consistency?: string;
    consistency_threshold?: number;
    minimum_responses?: number;
    category_explanation?: string;
    subject_performance?: SubjectPerformanceStat[];
    subjects_with_insufficient_feedback?: SubjectWithInsufficientFeedbackStat[];
    subjects_without_feedback?: SubjectWithoutFeedbackStat[];
    subjects_with_feedback_count?: number;
    subjects_with_insufficient_feedback_count?: number;
    subjects_without_feedback_count?: number;
    pending_allocations_count?: number;
    question_stats: Record<string, number>;
}

const QUESTION_LABELS: Record<string, string> = Object.fromEntries(
    FEEDBACK_QUESTIONS.map((q) => [q.key, q.label])
);

const QUESTION_SHORT_LABELS: Record<string, string> = Object.fromEntries(
    FEEDBACK_QUESTIONS.map((q) => [q.key, q.shortLabel])
);

interface Summary {
    excellent: number;
    good: number;
    needs_improvement: number;
    insufficient_data: number;
    total_teachers: number;
    global_question_stats?: Record<string, { mean: number; std: number; threshold: number }>;
}

type AnalyticsFilterMode = 'session' | 'period';
interface AnalyticsFilterValues {
    academicSession: string;
    dateRange: string;
    customStart: string;
    customEnd: string;
}
interface AppliedAnalyticsFilters extends AnalyticsFilterValues {
    mode: AnalyticsFilterMode;
}

let TICK_IMG_B64 = "";
let CROSS_IMG_B64 = "";

const loadBase64Image = async (url: string): Promise<string> => {
    try {
        const response = await fetch(url);
        const blob = await response.blob();
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    } catch (e) {
        console.error("Failed to load image", url, e);
        return "";
    }
};

const COLORS: Record<string, string> = {
    Excellent: '#10b981',
    Good: '#3b82f6',
    'Need Improvement': '#ef4444',
    'Insufficient Data': '#a855f7'
};

export default function PerformanceReport() {
    const initialAcademicSession = getDefaultAcademicSession();
    const [data, setData] = useState<TeacherStat[]>([]);
    const [summary, setSummary] = useState<Summary | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [search, setSearch] = useState('');
    const [selectedTeacher, setSelectedTeacher] = useState<TeacherStat | null>(null);
    const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
    const [activeFilterMode, setActiveFilterMode] = useState<AnalyticsFilterMode>('session');
    const [draftFilterValues, setDraftFilterValues] = useState<AnalyticsFilterValues>({
        academicSession: initialAcademicSession,
        dateRange: '',
        customStart: '',
        customEnd: '',
    });
    const [appliedFilterValues, setAppliedFilterValues] = useState<AppliedAnalyticsFilters>({
        mode: 'session',
        academicSession: initialAcademicSession,
        dateRange: '',
        customStart: '',
        customEnd: '',
    });
    const [appliedStart, setAppliedStart] = useState<string | null>(null);
    const [appliedEnd, setAppliedEnd] = useState<string | null>(null);
    const initialLoadStarted = useRef(false);
    const [allowedRanges, setAllowedRanges] = useState<string[]>([
        'last_6_months',
        'last_1_year',
        'last_2_years',
        'last_3_years',
        'last_5_years'
    ]);

    const fetchReports = async (filters: AppliedAnalyticsFilters) => {
        setIsLoading(true);
        setLoadError('');
        try {
            let url = '/dashboard-admin/reports/teacher-performance/?';
            if (filters.mode === 'session') {
                url += `session=${encodeURIComponent(filters.academicSession || 'all')}`;
            } else {
                url += `range=${encodeURIComponent(filters.dateRange || 'last_6_months')}`;
            }
            if (filters.mode === 'period' && filters.dateRange === 'custom' && filters.customStart && filters.customEnd) {
                url += `&start_date=${filters.customStart}&end_date=${filters.customEnd}`;
            }
            const res = await apiFetch(url);
            const result = await res.json();
            if (result.status !== 'ok') {
                throw new Error(result.error || 'Unable to generate analytics. Please try again.');
            }
            setData(result.data);
            setSummary(result.summary);
            setAppliedFilterValues(filters);
            setAppliedStart(result.date_range?.start_date || null);
            setAppliedEnd(result.date_range?.end_date || null);
            if (result.allowed_ranges) setAllowedRanges(result.allowed_ranges.filter((range: string) => range !== 'custom'));
        } catch (error) {
            console.error("Failed to fetch reports:", error);
            setLoadError(error instanceof Error ? error.message : 'Unable to generate analytics. Please try again.');
        } finally {
            setIsLoading(false);
        }
    };

    useEffect(() => {
        if (initialLoadStarted.current) return;
        initialLoadStarted.current = true;
        void fetchReports({
            mode: 'session',
            academicSession: initialAcademicSession,
            dateRange: '',
            customStart: '',
            customEnd: '',
        });
    }, []);

    const applyDraftFilters = () => {
        const filters: AppliedAnalyticsFilters = activeFilterMode === 'session'
            ? {
                mode: 'session',
                academicSession: draftFilterValues.academicSession || 'all',
                dateRange: '',
                customStart: '',
                customEnd: '',
            }
            : {
                mode: 'period',
                academicSession: '',
                dateRange: draftFilterValues.dateRange || 'last_6_months',
                customStart: draftFilterValues.customStart,
                customEnd: draftFilterValues.customEnd,
            };
        void fetchReports(filters);
    };

    const getActiveFilterLabel = () => {
        if (appliedFilterValues.mode === 'session') {
            return appliedFilterValues.academicSession && appliedFilterValues.academicSession !== 'all'
                ? `Academic Session: ${appliedFilterValues.academicSession}`
                : 'Academic Session: All Sessions';
        }
        if (appliedFilterValues.dateRange === 'custom' && appliedStart && appliedEnd) {
            return `Data Period: ${new Date(appliedStart).toLocaleDateString()} to ${new Date(appliedEnd).toLocaleDateString()}`;
        }
        if (appliedFilterValues.dateRange === 'all_time') return 'Data Period: All Time';
        return `Data Period: ${(appliedFilterValues.dateRange || 'last_6_months').replaceAll('_', ' ')}`;
    };

    const goToAccessControl = (allocation: SubjectWithoutFeedbackStat) => {
        const params = new URLSearchParams({
            tab: 'access',
            allocationId: String(allocation.allocation_id),
            subjectCode: allocation.subject_code,
            subjectName: allocation.subject_name,
            branch: allocation.branch,
            year: String(allocation.year),
            semester: String(allocation.semester),
            section: String(allocation.section),
            session: allocation.academic_session,
            teacherId: allocation.teacher_id,
            teacherName: allocation.teacher_name,
        });
        window.location.assign(`/admin?${params.toString()}`);
    };

    const filteredData = data.filter(t => {
        const matchesSearch = t.full_name.toLowerCase().includes(search.toLowerCase()) ||
            t.teacher_id.toLowerCase().includes(search.toLowerCase());
        const matchesCategory = categoryFilter ? t.category === categoryFilter : true;
        return matchesSearch && matchesCategory;
    });
    const pendingAllocationGroups = Object.values((selectedTeacher?.subjects_without_feedback ?? []).reduce<Record<string, { subject_name: string; subject_code: string; allocations: SubjectWithoutFeedbackStat[] }>>((groups, allocation) => {
        const key = allocation.subject_code;
        groups[key] ??= { subject_name: allocation.subject_name, subject_code: allocation.subject_code, allocations: [] };
        groups[key].allocations.push(allocation);
        return groups;
    }, {}));

    const pieData = summary ? [
        { name: 'Excellent', value: summary.excellent },
        { name: 'Good', value: summary.good },
        { name: 'Need Improvement', value: summary.needs_improvement },
        { name: 'Insufficient Data', value: summary.insufficient_data }
    ].filter(v => v.value > 0) : [];

    const ratedTeachers = data.filter((teacher) => teacher.average_rating !== null && teacher.response_count > 0);
    const topPerformers = [...ratedTeachers]
        .sort((a, b) => (b.average_rating ?? 0) - (a.average_rating ?? 0))
        .slice(0, 5);
    const noFeedbackMessage = appliedFilterValues.mode === 'session'
        ? appliedFilterValues.academicSession === 'all'
            ? 'No feedback responses were received for these subjects during the selected sessions.'
            : 'No feedback responses were received for these subjects during this academic session.'
        : 'No feedback responses were received for these subjects during the selected data period.';

    const getRadarData = (teacher: TeacherStat) => {
        return Object.entries(teacher.question_stats).map(([key, value]) => ({
            subject: QUESTION_SHORT_LABELS[key] || key,
            A: value,
            fullMark: 5,
        }));
    };

    const handleExportPDF = async () => {
        if (!TICK_IMG_B64) TICK_IMG_B64 = await loadBase64Image("https://ik.imagekit.io/nouse/New%20Folder/green%20tick");
        if (!CROSS_IMG_B64) CROSS_IMG_B64 = await loadBase64Image("https://ik.imagekit.io/nouse/New%20Folder/cross");

        const doc = new jsPDF();

        // Add Title
        doc.setFontSize(20);
        doc.setTextColor(67, 56, 202); // indigo-700
        doc.text("Faculty Performance Report", 14, 22);

        doc.setFontSize(10);
        doc.setTextColor(100);
        doc.text(`Generated on: ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()}`, 14, 28);
        
        const periodText = getActiveFilterLabel();
        doc.text(periodText, 14, 34);

        // Final Summary
        doc.setFontSize(12);
        doc.setTextColor(0);
        doc.text("Executive Summary", 14, 44);

        autoTable(doc, {
            startY: 49,
            head: [['Teachers with Feedback', 'Excellent', 'Good', 'Need Improvement']],
            body: [[
                summary?.total_teachers || 0,
                summary?.excellent || 0,
                summary?.good || 0,
                summary?.needs_improvement || 0
            ]],
            theme: 'grid',
            headStyles: { fillColor: [67, 56, 202] }
        });

        // Detail Table
        doc.text("Detailed Scorecard", 14, (doc as any).lastAutoTable.finalY + 15);

        const tableBody = filteredData.map(t => {
            let verdictStatus = 'BLANK';
            if (t.category === 'Need Improvement') verdictStatus = 'CROSS';
            else if (t.category === 'Excellent' || t.category === 'Good') verdictStatus = 'TICK';
            else verdictStatus = t.category;

            return [
                t.teacher_id,
                t.full_name,
                t.average_rating == null ? 'Unavailable' : t.average_rating.toFixed(2),
                t.response_count.toString(),
                verdictStatus
            ];
        });

        const deferredImages = new Map();

        autoTable(doc, {
            startY: (doc as any).lastAutoTable.finalY + 20,
            head: [['ID', 'Full Name', 'Rating', 'Responses', 'Verdict']],
            body: tableBody,
            headStyles: { fillColor: [67, 56, 202] },
            alternateRowStyles: { fillColor: [248, 250, 252] },
            styles: { minCellHeight: 12, valign: 'middle' },
            columnStyles: {
                4: { halign: 'center' }
            },
            didParseCell: (data) => {
                if (data.section === 'body' && data.column.index === 4) {
                    const rawStatus = (data.row.raw as string[])[4];
                    if (rawStatus === 'TICK' || rawStatus === 'CROSS') {
                        data.cell.text = [''];
                    }
                }
            },
            didDrawCell: (data) => {
                if (data.section === 'body' && data.column.index === 4) {
                    const rawStatus = (data.row.raw as string[])[4];
                    const imgB64 = rawStatus === 'TICK' ? TICK_IMG_B64 : (rawStatus === 'CROSS' ? CROSS_IMG_B64 : null);
                    if (imgB64) {
                        const pageNum = data.pageNumber || (doc.internal as any).getCurrentPageInfo().pageNumber;
                        deferredImages.set(data.row.index, {
                            pageNumber: pageNum,
                            x: data.cell.x,
                            y: data.cell.y,
                            width: data.cell.width,
                            height: data.cell.height,
                            imgB64
                        });
                    }
                }
            }
        });

        // Draw all captured images on their correct final layout coordinates
        for (const imgData of Array.from(deferredImages.values())) {
            doc.setPage(imgData.pageNumber);
            const dim = 10;
            const imgX = imgData.x + (imgData.width / 2) - (dim / 2);
            const imgY = imgData.y + (imgData.height / 2) - (dim / 2);
            doc.addImage(imgData.imgB64, 'PNG', imgX, imgY, dim, dim);
        }

        doc.save(`Faculty_Performance_Report_${new Date().toISOString().split('T')[0]}.pdf`);
    };

    const handleExportTeacherPDF = (teacher: TeacherStat) => {
        const doc = new jsPDF();
        const getLastTableY = () => (doc as jsPDF & { lastAutoTable: { finalY: number } }).lastAutoTable.finalY;
        const teacherHasFeedback = teacher.response_count > 0;
        const teacherRating = teacher.average_rating == null ? 'Unavailable' : `${teacher.average_rating.toFixed(2)} / 5.0`;

        const pageWidth = doc.internal.pageSize.getWidth();
        const categoryColors: Record<string, [number, number, number]> = {
            Excellent: [5, 150, 105],
            Good: [37, 99, 235],
            'Insufficient Data': [147, 51, 234],
            'No Feedback': [100, 116, 139],
        };
        const categoryColor = categoryColors[teacher.category] ?? [225, 29, 72];
        const periodText = getActiveFilterLabel();

        // Report title and teacher profile header
        doc.setFillColor(67, 56, 202);
        doc.rect(0, 0, pageWidth, 5, 'F');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(21);
        doc.setTextColor(30, 41, 59);
        doc.text('Teacher Performance Report', 14, 22);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(100, 116, 139);
        doc.text(`Generated ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()}  |  Period: ${periodText}`, 14, 29);

        doc.setFillColor(248, 250, 252);
        doc.setDrawColor(226, 232, 240);
        doc.roundedRect(14, 36, pageWidth - 28, 27, 3, 3, 'FD');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(14);
        doc.setTextColor(15, 23, 42);
        doc.text(teacher.full_name, 20, 47);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(100, 116, 139);
        doc.text(`Teacher ID: ${teacher.teacher_id}`, 20, 55);
        const categoryWidth = Math.max(25, doc.getTextWidth(teacher.category) + 12);
        doc.setFillColor(...categoryColor);
        doc.roundedRect(pageWidth - 20 - categoryWidth, 42, categoryWidth, 11, 5, 5, 'F');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(9);
        doc.setTextColor(255, 255, 255);
        doc.text(teacher.category, pageWidth - 20 - categoryWidth / 2, 49.2, { align: 'center' });

        // Compact performance summary
        autoTable(doc, {
            startY: 70,
            head: [['OVERALL RATING', 'TOTAL FEEDBACKS', 'PERFORMANCE CATEGORY']],
            body: [[teacherRating, teacher.response_count.toString(), teacher.category]],
            theme: 'grid',
            headStyles: { fillColor: [67, 56, 202], textColor: 255, fontSize: 8, fontStyle: 'bold', halign: 'center' },
            bodyStyles: { textColor: [30, 41, 59], fontSize: 12, fontStyle: 'bold', halign: 'center', cellPadding: 5 },
            columnStyles: { 2: { textColor: categoryColor } },
            styles: { lineColor: [226, 232, 240], lineWidth: 0.25 },
        });

        let sectionY = getLastTableY() + 11;
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(14);
        doc.setTextColor(30, 41, 59);
        doc.text(teacherHasFeedback ? 'Why This Rating?' : 'Report Availability', 14, sectionY);
        doc.setDrawColor(199, 210, 254);
        doc.setLineWidth(0.7);
        doc.line(14, sectionY + 3, pageWidth - 14, sectionY + 3);
        autoTable(doc, {
            startY: sectionY + 6,
            body: teacherHasFeedback ? [
                ['Average Score', teacherRating],
                ['Standard Deviation', teacher.std_deviation != null ? teacher.std_deviation.toFixed(2) : 'Unavailable'],
                ['Rating Consistency', `${teacher.rating_consistency ?? 'Unavailable'}${teacher.consistency_threshold != null && teacher.rating_consistency ? ` (std. dev. threshold: ${teacher.consistency_threshold.toFixed(2)})` : ''}`],
                ['Final Classification', teacher.category],
            ] : [[teacher.category_explanation || 'No feedback responses were received for this teacher during the selected reporting period.']],
            theme: 'grid',
            styles: { fontSize: 9, cellPadding: 3.2, textColor: [51, 65, 85], lineColor: [226, 232, 240], lineWidth: 0.2 },
            columnStyles: { 0: { cellWidth: 72, fontStyle: 'bold', fillColor: [248, 250, 252] }, 1: { cellWidth: pageWidth - 100 } },
            didParseCell: (data) => {
                if (data.section === 'body' && data.column.index === 1 && data.row.index === 3) {
                    data.cell.styles.textColor = categoryColor;
                    data.cell.styles.fontStyle = 'bold';
                }
            },
        });
        const explanation = teacher.category_explanation || `The classification is ${teacher.category}. A detailed explanation is unavailable for this report.`;
        autoTable(doc, {
            startY: getLastTableY() + 4,
            body: [[explanation]],
            theme: 'plain',
            styles: { fontSize: 9, cellPadding: 5, textColor: [71, 85, 105], fillColor: [238, 242, 255], overflow: 'linebreak', lineColor: [199, 210, 254], lineWidth: 0.3 },
            margin: { left: 14, right: 14 },
        });

        // Detailed parameter scorecard
        sectionY = getLastTableY() + 12;
        if (sectionY > 260) {
            doc.addPage();
            sectionY = 20;
        }
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(14);
        doc.setTextColor(30, 41, 59);
        doc.text('Performance Breakdown', 14, sectionY);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(100, 116, 139);
        doc.text('Scores across the 10 evaluation parameters', 14, sectionY + 6);

        const parametersBody = Object.entries(teacher.question_stats).map(([key, value]) => {
            const rating = getRatingPresentation(value);
            return [
                QUESTION_LABELS[key] || key,
                `${Number(value).toFixed(2)} / 5.0`,
                rating.category,
                rating.color,
            ];
        });

        if (parametersBody.length > 0) autoTable(doc, {
            startY: sectionY + 10,
            head: [['EVALUATION PARAMETER', 'SCORE', 'VERDICT']],
            body: parametersBody,
            headStyles: { fillColor: [67, 56, 202], textColor: 255, fontSize: 8, fontStyle: 'bold' },
            alternateRowStyles: { fillColor: [248, 250, 252] },
            styles: { minCellHeight: 12, valign: 'middle', fontSize: 8.5, cellPadding: 3, lineColor: [226, 232, 240], lineWidth: 0.2 },
            columnStyles: {
                0: { cellWidth: 112 },
                1: { cellWidth: 40, halign: 'center', fontStyle: 'bold' },
                2: { cellWidth: 28, halign: 'center' }
            },
            didParseCell: (data) => {
                if (data.section === 'body' && data.column.index === 2) {
                    const color = (data.row.raw as string[])[3];
                    const [red, green, blue] = color.match(/[\da-f]{2}/gi)?.map((part) => parseInt(part, 16)) ?? [15, 23, 42];
                    data.cell.styles.textColor = [red, green, blue];
                    data.cell.styles.fontStyle = 'bold';
                }
            }
        });
        else doc.text('No feedback responses are available for the selected reporting period.', 14, sectionY + 10);

        const subjectReports = teacher.subject_performance ?? [];
        if (subjectReports.length > 0) {
            let subjectY = getLastTableY() + 12;
            if (subjectY > 255) {
                doc.addPage();
                subjectY = 20;
            }
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(14);
            doc.setTextColor(30, 41, 59);
            doc.text('Subject Performance Comparison', 14, subjectY);
            subjectY += 8;
            doc.setFont('helvetica', 'normal');
            doc.setFontSize(8);
            doc.setTextColor(100, 116, 139);
            doc.text('Average rating by subject (scale: 0 to 5)', 14, subjectY);
            subjectY += 5;
            doc.text(`Subjects with feedback: ${teacher.subjects_with_feedback_count ?? subjectReports.length}  |  Insufficient responses: ${teacher.subjects_with_insufficient_feedback_count ?? 0}  |  No feedback: ${teacher.subjects_without_feedback_count ?? 0}`, 14, subjectY);
            subjectY += 6;

            for (const subject of subjectReports) {
                if (subjectY > 270) {
                    doc.addPage();
                    subjectY = 20;
                }
                const label = `${subject.subject_name} (${subject.subject_code}) · ${subject.response_count} responses`;
                doc.setFont('helvetica', 'normal');
                doc.setFontSize(8);
                doc.setTextColor(51, 65, 85);
                doc.text(label.length > 37 ? `${label.slice(0, 34)}...` : label, 14, subjectY + 4);
                doc.setFillColor(241, 245, 249);
                doc.roundedRect(76, subjectY, 93, 6, 2, 2, 'F');
                const [barR, barG, barB] = categoryColors[subject.category] ?? [100, 116, 139];
                doc.setFillColor(barR, barG, barB);
                doc.roundedRect(76, subjectY, Math.max(1, 93 * Math.min(5, Math.max(0, subject.average_rating)) / 5), 6, 2, 2, 'F');
                doc.setFont('helvetica', 'bold');
                doc.text(`${subject.average_rating.toFixed(2)} / 5.0`, 173, subjectY + 4.5);
                subjectY += 10;
            }

            for (const subject of subjectReports) {
                if (subjectY > 220) {
                    doc.addPage();
                    subjectY = 20;
                }
                doc.setFont('helvetica', 'bold');
                doc.setFontSize(11);
                doc.setTextColor(30, 41, 59);
                doc.text(`${subject.subject_name} (${subject.subject_code})`, 14, subjectY);
                autoTable(doc, {
                    startY: subjectY + 3,
                    body: [
                        ['Average Score', `${subject.average_rating.toFixed(2)} / 5.0`],
                        ['Standard Deviation', subject.std_deviation != null ? subject.std_deviation.toFixed(2) : 'Unavailable'],
                        ['Rating Consistency', subject.rating_consistency],
                        ['Feedback Responses', `${subject.response_count} (${subject.minimum_responses} required)`],
                        ['Final Classification', subject.category],
                    ],
                    theme: 'grid',
                    styles: { fontSize: 8, cellPadding: 2.5, textColor: [51, 65, 85], lineColor: [226, 232, 240], lineWidth: 0.2 },
                    columnStyles: { 0: { cellWidth: 55, fontStyle: 'bold', fillColor: [248, 250, 252] }, 1: { cellWidth: 124 } },
                });
                autoTable(doc, {
                    startY: getLastTableY() + 3,
                    body: [[subject.category_explanation]],
                    theme: 'plain',
                    styles: { fontSize: 8, cellPadding: 4, textColor: [71, 85, 105], fillColor: [238, 242, 255], overflow: 'linebreak' },
                    margin: { left: 14, right: 14 },
                });
                if (subject.response_count > 0) {
                    const questionRows = Object.entries(subject.question_stats).map(([key, value]) => [
                        QUESTION_LABELS[key] || key,
                        `${value.toFixed(2)} / 5.0`,
                        getRatingPresentation(value).category,
                    ]);
                    autoTable(doc, {
                        startY: getLastTableY() + 3,
                        head: [['Evaluation Parameter', 'Score', 'Verdict']],
                        body: questionRows,
                        theme: 'grid',
                        headStyles: { fillColor: [79, 70, 229], fontSize: 7 },
                        styles: { fontSize: 7, cellPadding: 2, lineColor: [226, 232, 240], lineWidth: 0.2 },
                        columnStyles: { 0: { cellWidth: 118 }, 1: { cellWidth: 32, halign: 'center' }, 2: { cellWidth: 29, halign: 'center' } },
                        didParseCell: (data) => {
                            if (data.section === 'body' && data.column.index === 2) {
                                const ratingColor = getRatingPresentation(subject.question_stats[`q${data.row.index + 1}`] ?? 0).color;
                                const [red, green, blue] = ratingColor.match(/[\da-f]{2}/gi)?.map((part) => parseInt(part, 16)) ?? [15, 23, 42];
                                data.cell.styles.textColor = [red, green, blue];
                                data.cell.styles.fontStyle = 'bold';
                            }
                        },
                    });
                }
                subjectY = getLastTableY() + 10;
            }
        }

        const insufficientSubjects = teacher.subjects_with_insufficient_feedback ?? [];
        const noFeedbackSubjects = teacher.subjects_without_feedback ?? [];
        if (insufficientSubjects.length || noFeedbackSubjects.length) {
            let listY = getLastTableY() + 12;
            if (listY > 250) { doc.addPage(); listY = 20; }
            if (insufficientSubjects.length) {
                doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(71, 85, 105);
                doc.text(`Subjects with insufficient feedback (${insufficientSubjects.length})`, 14, listY);
                autoTable(doc, {
                    startY: listY + 4,
                    head: [['Subject', 'Code', 'Responses', 'Required']],
                    body: insufficientSubjects.map((subject) => [subject.subject_name, subject.subject_code, subject.response_count, subject.minimum_responses]),
                    theme: 'grid', headStyles: { fillColor: [100, 116, 139] }, styles: { fontSize: 8, cellPadding: 3 },
                });
                listY = getLastTableY() + 10;
            }
            if (noFeedbackSubjects.length) {
                if (listY > 250) { doc.addPage(); listY = 20; }
                doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(71, 85, 105);
                doc.text(`Subjects Without Feedback (${teacher.subjects_without_feedback_count ?? new Set(noFeedbackSubjects.map((item) => item.subject_code)).size}; ${noFeedbackSubjects.length} class allocations)`, 14, listY);
                autoTable(doc, {
                    startY: listY + 4,
                    head: [['Subject', 'Code', 'Branch', 'Year', 'Semester', 'Section', 'Academic Session', 'Status']],
                    body: noFeedbackSubjects.map((item) => [item.subject_name, item.subject_code, item.branch, item.year, item.semester, item.section, item.academic_session, 'Feedback Pending']),
                    theme: 'grid', styles: { fontSize: 8, cellPadding: 3 },
                });
            }
        }

        const pageCount = doc.getNumberOfPages();
        for (let page = 1; page <= pageCount; page++) {
            doc.setPage(page);
            const footerY = doc.internal.pageSize.getHeight() - 10;
            doc.setDrawColor(226, 232, 240);
            doc.setLineWidth(0.3);
            doc.line(14, footerY - 4, pageWidth - 14, footerY - 4);
            doc.setFont('helvetica', 'normal');
            doc.setFontSize(8);
            doc.setTextColor(148, 163, 184);
            doc.text('Teacher Performance Report', 14, footerY);
            doc.text(`Page ${page} of ${pageCount}`, pageWidth - 14, footerY, { align: 'right' });
        }

        doc.save(`Teacher_Report_${teacher.full_name.replace(/\s+/g, '_')}.pdf`);
    };

    const handleExportDOC = () => {
        const periodText = getActiveFilterLabel();

        const tableRows = filteredData.map(t => {
            const categoryColor = t.category === 'No Feedback' ? '#64748b' : t.category === 'Excellent' ? '#059669' :
                t.category === 'Good' ? '#2563eb' :
                t.category === 'Need Improvement' ? '#dc2626' : '#9333ea';

            return `
                <tr>
                    <td style="padding: 10px 14px; border: 1px solid #e2e8f0; font-family: monospace; font-size: 13px; color: #4338ca; font-weight: bold;">${t.teacher_id}</td>
                    <td style="padding: 10px 14px; border: 1px solid #e2e8f0; font-weight: bold; font-size: 13px; color: #1e293b;">${t.full_name}</td>
                    <td style="padding: 10px 14px; border: 1px solid #e2e8f0; text-align: center; font-weight: bold; font-size: 13px; color: ${categoryColor};">${t.average_rating == null ? 'Unavailable' : t.average_rating.toFixed(2)}</td>
                    <td style="padding: 10px 14px; border: 1px solid #e2e8f0; text-align: center; font-size: 13px;">${t.response_count}</td>
                    <td style="padding: 10px 14px; border: 1px solid #e2e8f0; text-align: center; font-weight: bold; font-size: 12px; color: ${categoryColor};">${t.category}</td>
                </tr>
            `;
        }).join('');

        const htmlContent = `
            <html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
            <head>
                <meta charset="utf-8">
                <title>Faculty Performance Report</title>
                <style>
                    body { font-family: 'Segoe UI', Calibri, Arial, sans-serif; margin: 30px; color: #1e293b; }
                    h1 { color: #4338ca; font-size: 24px; margin-bottom: 4px; }
                    h2 { color: #1e293b; font-size: 18px; margin-top: 24px; margin-bottom: 12px; }
                    .subtitle { color: #64748b; font-size: 12px; margin-bottom: 20px; }
                    .grid-table { width: 100%; border-collapse: collapse; margin-top: 10px; margin-bottom: 20px; }
                    .grid-table th { background-color: #4338ca; color: #ffffff; padding: 10px 14px; border: 1px solid #4338ca; font-size: 13px; text-align: left; }
                    .grid-table td { padding: 10px 14px; border: 1px solid #e2e8f0; }
                </style>
            </head>
            <body>
                <h1>Faculty Performance Report</h1>
                <div class="subtitle">Generated on: ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()} | Period: ${periodText}</div>
                
                <h2>Executive Summary</h2>
                <table class="grid-table">
                    <thead>
                        <tr>
                            <th>Teachers with Feedback</th>
                            <th style="text-align: center;">Excellent</th>
                            <th style="text-align: center;">Good</th>
                            <th style="text-align: center;">Need Improvement</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td style="font-size: 16px; font-weight: bold; color: #4338ca;">${summary?.total_teachers || 0}</td>
                            <td style="text-align: center; font-weight: bold; color: #059669; font-size: 14px;">${summary?.excellent || 0}</td>
                            <td style="text-align: center; font-weight: bold; color: #2563eb; font-size: 14px;">${summary?.good || 0}</td>
                            <td style="text-align: center; font-weight: bold; color: #dc2626; font-size: 14px;">${summary?.needs_improvement || 0}</td>
                        </tr>
                    </tbody>
                </table>

                <h2>Detailed Scorecard</h2>
                <table class="grid-table">
                    <thead>
                        <tr>
                            <th style="width: 15%;">Teacher ID</th>
                            <th style="width: 35%;">Full Name</th>
                            <th style="width: 15%; text-align: center;">Rating</th>
                            <th style="width: 15%; text-align: center;">Responses</th>
                            <th style="width: 20%; text-align: center;">Category</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${tableRows}
                    </tbody>
                </table>
            </body>
            </html>
        `;

        const blob = new Blob(['\ufeff' + htmlContent], {
            type: 'application/msword'
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `Faculty_Performance_Report_${new Date().toISOString().split('T')[0]}.doc`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    };

    const handleExportTeacherDOC = (teacher: TeacherStat) => {
        const periodText = getActiveFilterLabel();
        const teacherHasFeedback = teacher.response_count > 0;
        const teacherRating = teacher.average_rating == null ? 'Unavailable' : `${teacher.average_rating.toFixed(2)} / 5.0`;

        const parametersRows = Object.entries(teacher.question_stats).map(([key, value]) => {
            const rating = getRatingPresentation(value);

            return `
                <tr>
                    <td style="padding: 10px 14px; border: 1px solid #e2e8f0; font-size: 13px; color: #1e293b;">${QUESTION_LABELS[key] || key}</td>
                    <td style="padding: 10px 14px; border: 1px solid #e2e8f0; text-align: center; font-weight: bold; font-size: 13px; color: #4338ca;">${value} / 5.0</td>
                    <td style="padding: 10px 14px; border: 1px solid #e2e8f0; text-align: center; font-weight: bold; font-size: 12px; color: ${rating.color};">${rating.category}</td>
                </tr>
            `;
        }).join('');

        const subjectReports = teacher.subject_performance ?? [];
        const insufficientSubjects = teacher.subjects_with_insufficient_feedback ?? [];
        const noFeedbackSubjects = teacher.subjects_without_feedback ?? [];
        const subjectComparisonRows = subjectReports.map((subject) => {
            const rating = getRatingPresentation(subject.average_rating);
            return `<tr>
                <td>${subject.subject_name}</td>
                <td style="text-align:center; font-family:monospace;">${subject.subject_code}</td>
                <td style="text-align:center; font-weight:bold;">${subject.average_rating.toFixed(2)} / 5.0</td>
                <td style="text-align:center;">${subject.response_count}</td>
                <td style="text-align:center; color:${COLORS[subject.category] ?? rating.color}; font-weight:bold;">${subject.category}</td>
            </tr>`;
        }).join('');
        const subjectDetailSections = subjectReports.map((subject) => {
            const subjectParameterRows = Object.entries(subject.question_stats).map(([key, value]) => {
                const rating = getRatingPresentation(value);
                return `<tr>
                    <td>${QUESTION_LABELS[key] || key}</td>
                    <td style="text-align:center; font-weight:bold;">${value.toFixed(2)} / 5.0</td>
                    <td style="text-align:center; color:${rating.color}; font-weight:bold;">${rating.category}</td>
                </tr>`;
            }).join('');
            return `<h3>${subject.subject_name} (${subject.subject_code})</h3>
                <table class="grid-table"><tbody>
                    <tr><td><strong>Average Score</strong></td><td>${subject.average_rating.toFixed(2)} / 5.0</td></tr>
                    <tr><td><strong>Standard Deviation</strong></td><td>${subject.std_deviation != null ? subject.std_deviation.toFixed(2) : 'Unavailable'}</td></tr>
                    <tr><td><strong>Rating Consistency</strong></td><td>${subject.rating_consistency}</td></tr>
                    <tr><td><strong>Feedback Responses</strong></td><td>${subject.response_count} (${subject.minimum_responses} required)</td></tr>
                    <tr><td><strong>Final Classification</strong></td><td>${subject.category}</td></tr>
                </tbody></table>
                <p style="background:#eef2ff; border:1px solid #c7d2fe; padding:12px; line-height:1.5;">${subject.category_explanation}</p>
                ${subject.response_count > 0 ? `<table class="grid-table"><thead><tr><th>Evaluation Parameter</th><th>Score</th><th>Verdict</th></tr></thead><tbody>${subjectParameterRows}</tbody></table>` : '<p>No feedback was received for this subject in the selected period.</p>'}`;
        }).join('');

        const htmlContent = `
            <html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
            <head>
                <meta charset="utf-8">
                <title>Teacher Performance Report - ${teacher.full_name}</title>
                <style>
                    body { font-family: 'Segoe UI', Calibri, Arial, sans-serif; margin: 30px; color: #1e293b; }
                    h1 { color: #4338ca; font-size: 24px; margin-bottom: 4px; }
                    h2 { color: #1e293b; font-size: 18px; margin-top: 24px; margin-bottom: 12px; }
                    .subtitle { color: #64748b; font-size: 12px; margin-bottom: 20px; }
                    .info-box { background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 24px; }
                    .grid-table { width: 100%; border-collapse: collapse; margin-top: 10px; margin-bottom: 20px; }
                    .grid-table th { background-color: #4338ca; color: #ffffff; padding: 10px 14px; border: 1px solid #4338ca; font-size: 13px; text-align: left; }
                    .grid-table td { padding: 10px 14px; border: 1px solid #e2e8f0; }
                </style>
            </head>
            <body>
                <h1>Teacher Performance Report</h1>
                <div class="subtitle">Generated on: ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()} | Period: ${periodText}</div>
                
                <div class="info-box">
                    <table style="width: 100%; border: none;">
                        <tr>
                            <td style="border: none; width: 50%;">
                                <div style="font-size: 20px; font-weight: bold; color: #0f172a;">${teacher.full_name}</div>
                                <div style="font-size: 13px; color: #64748b; font-family: monospace;">Teacher ID: ${teacher.teacher_id}</div>
                            </td>
                            <td style="border: none; width: 50%; text-align: right;">
                                <div style="font-size: 11px; text-transform: uppercase; color: #94a3b8; font-weight: bold;">Category</div>
                                <div style="font-size: 15px; font-weight: bold; color: #4338ca;">${teacher.category}</div>
                            </td>
                        </tr>
                    </table>
                </div>

                <h2>Performance Summary</h2>
                <table class="grid-table">
                    <thead>
                        <tr>
                            <th>Overall Rating</th>
                            <th style="text-align: center;">Total Feedbacks</th>
                            <th style="text-align: center;">Performance Category</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td style="font-size: 16px; font-weight: bold; color: #4338ca;">${teacherRating}</td>
                            <td style="text-align: center; font-weight: bold; font-size: 14px;">${teacher.response_count}</td>
                            <td style="text-align: center; font-weight: bold; font-size: 13px;">${teacher.category}</td>
                        </tr>
                    </tbody>
                </table>

                <h2>${teacherHasFeedback ? 'Why This Rating?' : 'Report Availability'}</h2>
                <table class="grid-table">
                    <tbody>
                        ${teacherHasFeedback ? `<tr><td><strong>Average Score</strong></td><td>${teacherRating}</td></tr>` : `<tr><td colspan="2">${teacher.category_explanation || 'No feedback responses were received for this teacher during the selected reporting period.'}</td></tr>`}
                        ${teacherHasFeedback ? `
                        <tr><td><strong>Standard Deviation</strong></td><td>${teacher.std_deviation != null ? teacher.std_deviation.toFixed(2) : 'Unavailable'}</td></tr>
                        <tr><td><strong>Rating Consistency</strong></td><td>${teacher.rating_consistency ?? 'Unavailable'}${teacher.consistency_threshold != null && teacher.rating_consistency ? ` (std. dev. threshold: ${teacher.consistency_threshold.toFixed(2)})` : ''}</td></tr>
                        <tr><td><strong>Final Classification</strong></td><td>${teacher.category}</td></tr>
                        ` : ''}
                    </tbody>
                </table>
                <p style="background-color: #eef2ff; border: 1px solid #c7d2fe; padding: 12px; color: #475569; line-height: 1.5;">
                    <strong style="color: #6366f1;">Rating explanation</strong><br>
                    ${teacher.category_explanation || `The classification is ${teacher.category}. A detailed explanation is unavailable for this report.`}
                </p>

                <h2>Subject-wise Performance</h2>
                <p>Subjects with feedback: ${teacher.subjects_with_feedback_count ?? subjectReports.length}; insufficient responses: ${teacher.subjects_with_insufficient_feedback_count ?? 0}; without feedback: ${teacher.subjects_without_feedback_count ?? 0}.</p>
                ${subjectReports.length > 0 ? `
                    <h3>Subject Performance Comparison</h3>
                    <table class="grid-table"><thead><tr><th>Subject</th><th>Code</th><th>Average Rating</th><th>Responses</th><th>Classification</th></tr></thead><tbody>${subjectComparisonRows}</tbody></table>
                    ${subjectDetailSections}
                ` : ''}
                ${insufficientSubjects.length ? `<h3>Subjects with insufficient feedback (${insufficientSubjects.length})</h3><table class="grid-table"><thead><tr><th>Subject</th><th>Code</th><th>Responses</th><th>Required</th></tr></thead><tbody>${insufficientSubjects.map((subject) => `<tr><td>${subject.subject_name}</td><td>${subject.subject_code}</td><td>${subject.response_count}</td><td>${subject.minimum_responses}</td></tr>`).join('')}</tbody></table>` : ''}
                ${noFeedbackSubjects.length ? `<h3>Subjects Without Feedback (${teacher.subjects_without_feedback_count ?? new Set(noFeedbackSubjects.map((item) => item.subject_code)).size}; ${noFeedbackSubjects.length} class allocations)</h3><p>${noFeedbackMessage}</p><table class="grid-table"><thead><tr><th>Subject</th><th>Code</th><th>Branch</th><th>Year</th><th>Semester</th><th>Section</th><th>Academic Session</th><th>Status</th></tr></thead><tbody>${noFeedbackSubjects.map((item) => `<tr><td>${item.subject_name}</td><td>${item.subject_code}</td><td>${item.branch}</td><td>${item.year}</td><td>${item.semester}</td><td>${item.section}</td><td>${item.academic_session}</td><td>Feedback Pending</td></tr>`).join('')}</tbody></table>` : ''}
                ${subjectReports.length === 0 && insufficientSubjects.length === 0 && noFeedbackSubjects.length === 0 ? '<p>No subject allocation data is available for this teacher.</p>' : ''}

                <h2>Performance Breakdown (10 Evaluation Parameters)</h2>
                ${teacherHasFeedback ? `
                <table class="grid-table">
                    <thead>
                        <tr>
                            <th style="width: 60%;">Evaluation Parameter</th>
                            <th style="width: 20%; text-align: center;">Score (Out of 5)</th>
                            <th style="width: 20%; text-align: center;">Verdict</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${parametersRows}
                    </tbody>
                </table>
                ` : `<p>No evaluation parameter chart is available because this report period contains no feedback responses for the teacher.</p>`}
            </body>
            </html>
        `;

        const blob = new Blob(['\ufeff' + htmlContent], {
            type: 'application/msword'
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `Teacher_Report_${teacher.full_name.replace(/\s+/g, '_')}.doc`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    };

    return (
        <div className="space-y-8 animate-in fade-in duration-500">
            {/* Header and Controls */}
            <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 bg-white p-6 rounded-2xl border border-slate-200 shadow-sm">
                <div>
                    <h2 className="text-xl font-black text-slate-800">Performance Overview</h2>
                    <p className="text-sm text-slate-500 mt-1">Analytics and insights for faculty feedback</p>
                </div>
                
                <div className="flex w-full flex-col items-stretch gap-3 md:w-auto md:min-w-[360px]">
                    <div role="tablist" aria-label="Analytics filter mode" className="relative grid h-10 w-full grid-cols-2 rounded-full border border-slate-200 bg-slate-100 p-1 shadow-inner">
                        <span aria-hidden="true" className={cn(
                            "absolute bottom-1 left-1 top-1 w-[calc(50%-0.25rem)] rounded-full bg-white shadow-sm ring-1 ring-slate-200/70 transition-transform duration-300 ease-out",
                            activeFilterMode === 'period' && "translate-x-full"
                        )} />
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeFilterMode === 'session'}
                            onClick={() => {
                                if (activeFilterMode === 'session') return;
                                setActiveFilterMode('session');
                                setDraftFilterValues({ academicSession: initialAcademicSession, dateRange: '', customStart: '', customEnd: '' });
                            }}
                            className={cn("relative z-10 rounded-full px-3 text-xs font-semibold transition-colors", activeFilterMode === 'session' ? "text-slate-900" : "text-slate-500 hover:text-slate-700")}
                        >Academic Session</button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeFilterMode === 'period'}
                            onClick={() => {
                                if (activeFilterMode === 'period') return;
                                setActiveFilterMode('period');
                                setDraftFilterValues({ academicSession: '', dateRange: 'last_6_months', customStart: '', customEnd: '' });
                            }}
                            className={cn("relative z-10 rounded-full px-3 text-xs font-semibold transition-colors", activeFilterMode === 'period' ? "text-slate-900" : "text-slate-500 hover:text-slate-700")}
                        >Data Period</button>
                    </div>
                    {activeFilterMode === 'session' && <div className="space-y-1 min-w-0">
                        <span className="pl-1 text-[10px] font-black uppercase tracking-wider text-slate-400">Academic Session</span>
                        <div className="grid grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)] gap-2">
                            <Select
                                value={draftFilterValues.academicSession === 'all' || !draftFilterValues.academicSession ? 'all' : parseAcademicSession(draftFilterValues.academicSession).period}
                                onValueChange={(period) => {
                                    if (period === 'all') {
                                        setDraftFilterValues((current) => ({ ...current, academicSession: 'all' }));
                                        return;
                                    }
                                    const parsed = parseAcademicSession(draftFilterValues.academicSession);
                                    const fallbackYear = parseAcademicSession(initialAcademicSession).year;
                                    const next = buildAcademicSession(period as AcademicSessionPeriod, parsed.year || fallbackYear);
                                    if (next) setDraftFilterValues((current) => ({ ...current, academicSession: next }));
                                }}
                            >
                                <SelectTrigger className="h-10 min-w-[190px] rounded-xl border-slate-200 text-xs font-semibold">
                                    <SelectValue placeholder="Session" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">All Sessions</SelectItem>
                                    <SelectItem value={ACADEMIC_SESSION_PERIODS[0]}>January – June (Jan-Jun)</SelectItem>
                                    <SelectItem value={ACADEMIC_SESSION_PERIODS[1]}>July – December (Jul-Dec)</SelectItem>
                                </SelectContent>
                            </Select>
                            <Select
                                value={parseAcademicSession(draftFilterValues.academicSession).year || parseAcademicSession(initialAcademicSession).year}
                                disabled={draftFilterValues.academicSession === 'all'}
                                onValueChange={(year) => {
                                    const parsed = parseAcademicSession(draftFilterValues.academicSession);
                                    const next = buildAcademicSession(parsed.period || parseAcademicSession(initialAcademicSession).period, year);
                                    if (next) setDraftFilterValues((current) => ({ ...current, academicSession: next }));
                                }}
                            >
                                <SelectTrigger className="h-10 min-w-[92px] rounded-xl border-slate-200 text-xs font-semibold">
                                    <SelectValue placeholder="Year" />
                                </SelectTrigger>
                                <SelectContent>
                                    {getAcademicYearOptions().map((year) => <SelectItem key={year} value={year}>{year}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>}
                    {activeFilterMode === 'period' && <div className="space-y-1 min-w-0">
                    <span className="pl-1 text-[10px] font-black uppercase tracking-wider text-slate-400">Data Period</span>
                    <DateRangeSelector 
                        value={draftFilterValues.dateRange}
                        onChange={(rangeKey, start, end) => {
                            setDraftFilterValues((current) => ({
                                ...current,
                                dateRange: rangeKey,
                                customStart: start || '',
                                customEnd: end || '',
                            }));
                        }}
                        allowedRanges={allowedRanges}
                        startDate={draftFilterValues.customStart}
                        endDate={draftFilterValues.customEnd}
                        variant="compact"
                    />
                    </div>}
                    <button
                        type="button"
                        onClick={applyDraftFilters}
                        disabled={isLoading || (activeFilterMode === 'period' && draftFilterValues.dateRange === 'custom' && (!draftFilterValues.customStart || !draftFilterValues.customEnd))}
                        className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 text-sm font-bold text-white shadow-sm transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        Apply Filters
                    </button>
                    <span className="text-[11px] font-medium text-slate-500">Applied: {getActiveFilterLabel()}</span>
                </div>
            </div>

            {isLoading && data.length > 0 && (
                <div role="status" className="flex items-center gap-2 rounded-lg border border-indigo-100 bg-indigo-50/70 px-3 py-2 text-xs font-medium text-indigo-700">
                    <RefreshCw size={14} className="animate-spin" /> Updating analytics. Current results remain visible.
                </div>
            )}
            {loadError && data.length > 0 && (
                <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">{loadError}</div>
            )}
            {isLoading && data.length === 0 ? (
                <div className="flex min-h-56 flex-col items-center justify-center gap-3 rounded-2xl border border-slate-200 bg-white text-slate-500">
                    <RefreshCw size={24} className="animate-spin text-indigo-600" />
                    <p className="text-sm font-medium">Loading analytics…</p>
                </div>
            ) : loadError && data.length === 0 ? (
                <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{loadError}</div>
            ) : <>
            {/* Summary Cards */}
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-6">
                {[
                    { id: 'all', label: 'Teachers with Feedback', value: summary?.total_teachers, icon: Users, color: 'text-indigo-600', bg: 'bg-indigo-50', category: null },
                    { id: 'Excellent', label: 'Excellent', value: summary?.excellent, icon: Award, color: 'text-emerald-600', bg: 'bg-emerald-50', category: 'Excellent' },
                    { id: 'Good', label: 'Good', value: summary?.good, icon: TrendingUp, color: 'text-blue-600', bg: 'bg-blue-50', category: 'Good' },
                    { id: 'Need Improvement', label: 'Need Improvement', value: summary?.needs_improvement, icon: AlertCircle, color: 'text-rose-600', bg: 'bg-rose-50', category: 'Need Improvement' },
                    { id: 'Insufficient Data', label: 'Insufficient Data', value: summary?.insufficient_data, icon: Clock, color: 'text-purple-600', bg: 'bg-purple-50', category: 'Insufficient Data' },
                ].map((stat, i) => (
                    <button
                        key={i}
                        onClick={() => setCategoryFilter(stat.category === categoryFilter ? null : stat.category)}
                        className={cn(
                            "bg-white p-6 rounded-2xl border transition-all duration-300 flex items-center gap-4 text-left group hover:-translate-y-1 hover:shadow-lg",
                            categoryFilter === stat.category && stat.category !== null
                                ? "ring-2 ring-offset-2 ring-indigo-500 border-indigo-200 shadow-xl shadow-indigo-100/60 scale-[1.02]"
                                : "border-slate-200 shadow-sm hover:border-indigo-200"
                        )}
                    >
                        <div className={cn("p-3 rounded-xl transition-transform group-hover:scale-110", stat.bg, stat.color)}>
                            <stat.icon size={24} />
                        </div>
                        <div>
                            <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-1">{stat.label}</p>
                            <h3 className="text-2xl font-black text-slate-900 leading-none">{stat.value}</h3>
                        </div>
                        {categoryFilter === stat.category && stat.category !== null && (
                            <div className="ml-auto">
                                <Filter size={14} className="text-indigo-500 animate-pulse" />
                            </div>
                        )}
                    </button>
                ))}
            </div>

            {/* Charts Section */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
                {/* Distribution Chart */}
                <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm hover:shadow-md transition-shadow duration-300">
                    <h3 className="text-lg font-bold text-slate-800 mb-6 flex items-center gap-2.5">
                        <div className="w-2 h-2 rounded-full bg-indigo-500" />
                        <Award className="text-indigo-600" size={20} />
                        Performance Distribution
                    </h3>
                    {pieData.length > 0 ? <div className="h-[300px] w-full">
                        <ResponsiveContainer width="100%" height="100%">
                            <PieChart>
                                <Pie
                                    data={pieData}
                                    cx="50%"
                                    cy="50%"
                                    innerRadius={80}
                                    outerRadius={100}
                                    paddingAngle={5}
                                    dataKey="value"
                                    stroke="none"
                                >
                                    {pieData.map((entry, index) => (
                                        <Cell
                                            key={`cell-${index}`}
                                            fill={COLORS[entry.name as keyof typeof COLORS]}
                                            style={{ cursor: 'pointer', outline: 'none' }}
                                            onClick={() => setCategoryFilter(entry.name === categoryFilter ? null : entry.name)}
                                        />
                                    ))}
                                </Pie>
                                <Tooltip
                                    contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1)' }}
                                />
                                <Legend
                                    verticalAlign="bottom"
                                    height={36}
                                    onClick={(e) => setCategoryFilter(e.value === categoryFilter ? null : (e.value ?? null))}
                                />
                            </PieChart>
                        </ResponsiveContainer>
                    </div> : <div className="flex h-[220px] flex-col items-center justify-center gap-3 rounded-xl bg-slate-50 px-5 text-center text-slate-500">
                        <MessageSquare size={28} className="text-slate-400" />
                        <p className="max-w-sm text-sm">No feedback responses were received during the selected reporting period.</p>
                    </div>}
                </div>

                {/* Top Performers Bar Chart */}
                <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm hover:shadow-md transition-shadow duration-300">
                    <h3 className="text-lg font-bold text-slate-800 mb-6 flex items-center gap-2.5">
                        <div className="w-2 h-2 rounded-full bg-emerald-500" />
                        <TrendingUp className="text-indigo-600" size={20} />
                        Top Rated Faculty
                    </h3>
                    {topPerformers.length > 0 ? <div className="h-[300px] w-full">
                        <ResponsiveContainer width="100%" height="100%">
                            <BarChart data={topPerformers} layout="vertical">
                                <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#f1f5f9" />
                                <XAxis type="number" domain={[0, 5]} hide />
                                <YAxis
                                    dataKey="full_name"
                                    type="category"
                                    tick={{ fontSize: 12, fontWeight: 600, fill: '#64748b' }}
                                    width={120}
                                />
                                <Tooltip
                                    cursor={{ fill: '#f8fafc' }}
                                    contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1)' }}
                                />
                                <Bar dataKey="average_rating" radius={[0, 4, 4, 0]}>
                                    {topPerformers.map((entry, index) => (
                                        <Cell
                                            key={`cell-${index}`}
                                            fill={COLORS[entry.category as keyof typeof COLORS] || '#818cf8'}
                                            onClick={() => setSelectedTeacher(entry)}
                                            style={{ cursor: 'pointer' }}
                                        />
                                    ))}
                                </Bar>
                            </BarChart>
                        </ResponsiveContainer>
                    </div> : <div className="flex h-[220px] flex-col items-center justify-center gap-3 rounded-xl bg-slate-50 px-5 text-center text-slate-500">
                        <TrendingUp size={28} className="text-slate-400" />
                        <p className="max-w-sm text-sm">No teacher ratings are available for comparison in this period.</p>
                    </div>}
                </div>
            </div>

            {/* Detailed Table */}
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden hover:shadow-md transition-shadow duration-300">
                <div className="p-6 border-b border-slate-100 flex flex-col md:flex-row justify-between items-center gap-4 bg-gradient-to-r from-slate-50 to-white">
                    <div className="flex items-center gap-4">
                        <div>
                            <h3 className="text-xl font-black text-slate-900">Faculty Scorecard</h3>
                            <p className="text-xs text-slate-500 font-medium">Categorized listing of all evaluated teachers</p>
                        </div>
                        {categoryFilter && (
                            <motion.button
                                initial={{ opacity: 0, x: -10 }}
                                animate={{ opacity: 1, x: 0 }}
                                onClick={() => setCategoryFilter(null)}
                                className="px-3 py-1 bg-indigo-50 text-indigo-600 rounded-full text-[10px] font-black uppercase tracking-widest flex items-center gap-1.5 border border-indigo-100 hover:bg-indigo-100 transition-all"
                            >
                                <X size={12} />
                                Category: {categoryFilter}
                            </motion.button>
                        )}
                    </div>
                    <div className="flex items-center gap-3 w-full md:w-auto">
                        <div className="relative flex-1 md:w-64">
                            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
                            <input
                                type="text"
                                placeholder="Search teacher..."
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                className="w-full pl-10 pr-4 py-2 bg-white border border-slate-300 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none transition-all"
                            />
                        </div>
                        <button
                            onClick={handleExportPDF}
                            className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white rounded-xl hover:bg-indigo-700 transition-all shadow-md shadow-indigo-200 font-bold text-sm active:scale-95"
                        >
                            <FileDown size={18} />
                            Export PDF
                        </button>
                        <button
                            onClick={handleExportDOC}
                            className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-xl hover:bg-blue-700 transition-all shadow-md shadow-blue-200 font-bold text-sm active:scale-95"
                        >
                            <FileText size={18} />
                            Export DOC
                        </button>
                    </div>
                </div>

                <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                        <thead>
                            <tr className="bg-gradient-to-r from-slate-50 to-slate-100/50 text-slate-500 text-[10px] font-black uppercase tracking-widest border-b border-slate-100">
                                <th className="px-6 py-4">Teacher ID</th>
                                <th className="px-6 py-4">Full Name</th>
                                <th className="px-6 py-4 text-center">Avg Rating</th>
                                <th className="px-6 py-4 text-center">Responses</th>
                                <th className="px-6 py-4">Status</th>
                                <th className="px-6 py-4">Action</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                            {filteredData.map((teacher) => (
                                <tr key={teacher.teacher_id} className="hover:bg-indigo-50/40 transition-colors duration-150 group">
                                    <td className="px-6 py-4 text-sm font-mono text-slate-500">{teacher.teacher_id}</td>
                                    <td className="px-6 py-4">
                                        <p className="text-sm font-bold text-slate-900">{teacher.full_name}</p>
                                    </td>
                                    <td className="px-6 py-4 text-center">
                                        <div className="flex flex-col items-center">
                                            <span className={cn(
                                                "text-lg font-black",
                                                teacher.category === 'Excellent' ? "text-emerald-600" :
                                                    teacher.category === 'Good' ? "text-blue-600" :
                                                        teacher.category === 'Insufficient Data' ? "text-purple-600" : teacher.category === 'No Feedback' ? "text-slate-500" : "text-rose-600"
                                            )}>
                                                {teacher.average_rating == null ? 'No feedback' : teacher.average_rating.toFixed(2)}
                                            </span>
                                            {teacher.average_rating != null && <div className="w-16 h-1 bg-slate-100 rounded-full mt-1 overflow-hidden">
                                                <div className={cn("h-full",
                                                    teacher.category === 'Excellent' ? "bg-emerald-500" :
                                                        teacher.category === 'Good' ? "bg-blue-500" : "bg-purple-500"
                                                )} style={{ width: `${(teacher.average_rating / 5) * 100}%` }} />
                                            </div>}
                                        </div>
                                    </td>
                                    <td className="px-6 py-4 text-center">
                                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold bg-slate-100 text-slate-600">
                                            {teacher.response_count}
                                        </span>
                                    </td>
                                    <td className="px-6 py-4">
                                        <span className={cn(
                                            "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-wider border",
                                            teacher.category === 'Excellent' ? "bg-emerald-50 text-emerald-700 border-emerald-200" :
                                                teacher.category === 'Good' ? "bg-blue-50 text-blue-700 border-blue-200" :
                                                    teacher.category === 'Insufficient Data' ? "bg-purple-50 text-purple-700 border-purple-200" :
                                                        teacher.category === 'No Feedback' ? "bg-slate-100 text-slate-600 border-slate-200" : "bg-rose-50 text-rose-700 border-rose-200"
                                        )}>
                                            <span className={cn("w-1.5 h-1.5 rounded-full",
                                                teacher.category === 'Excellent' ? "bg-emerald-500" :
                                                    teacher.category === 'Good' ? "bg-blue-500" :
                                                        teacher.category === 'Insufficient Data' ? "bg-purple-500" : teacher.category === 'No Feedback' ? "bg-slate-400" : "bg-rose-500"
                                            )} />
                                            {teacher.category}
                                        </span>
                                    </td>
                                    <td className="px-6 py-4">
                                        <button
                                            onClick={() => setSelectedTeacher(teacher)}
                                            className="text-xs font-bold text-indigo-600 hover:text-indigo-800 uppercase tracking-wider opacity-100 md:opacity-60 md:group-hover:opacity-100 transition-all duration-200 flex items-center gap-1 hover:gap-2"
                                        >
                                            View Profile
                                            <ChevronRight size={14} />
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    {filteredData.length === 0 && (
                        <div className="py-12 flex flex-col items-center text-slate-400">
                            <TrendingUp size={48} className="opacity-10 mb-4" />
                            <p className="font-medium text-sm">No analytics data found for this selection.</p>
                        </div>
                    )}
                </div>
            </div>

            </>}

            {/* Teacher Profile Modal */}
            <AnimatePresence>
                {selectedTeacher && (
                    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 md:p-8">
                        <motion.div
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            onClick={() => setSelectedTeacher(null)}
                            className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm"
                        />
                        <motion.div
                            initial={{ opacity: 0, scale: 0.95, y: 20 }}
                            animate={{ opacity: 1, scale: 1, y: 0 }}
                            exit={{ opacity: 0, scale: 0.95, y: 20 }}
                            className="relative bg-white w-full max-w-4xl rounded-3xl shadow-2xl overflow-hidden flex min-h-0 flex-col md:flex-row max-h-[90vh] border-t-4 border-t-indigo-500"
                        >
                            {/* Left Sidebar: Profile Summary */}
                            <div className="min-h-0 max-h-[42vh] overflow-y-auto overscroll-contain [scrollbar-width:thin] [scrollbar-color:#cbd5e1_transparent] md:max-h-none md:w-1/3 md:flex-shrink-0 bg-gradient-to-b from-slate-50 to-white p-5 md:p-6 border-r border-slate-100">
                                <div className="flex flex-col items-center text-center">
                                    <div className={cn(
                                        "w-24 h-24 rounded-full flex items-center justify-center text-3xl font-black mb-4 border-4",
                                        selectedTeacher.category === 'Excellent' ? "bg-emerald-100 text-emerald-600 border-emerald-200" :
                                            selectedTeacher.category === 'Good' ? "bg-blue-100 text-blue-600 border-blue-200" :
                                                selectedTeacher.category === 'Insufficient Data' ? "bg-purple-100 text-purple-600 border-purple-200" :
                                                    selectedTeacher.category === 'No Feedback' ? "bg-slate-100 text-slate-500 border-slate-200" : "bg-rose-100 text-rose-600 border-rose-200"
                                    )}>
                                        {selectedTeacher.full_name.charAt(0)}
                                    </div>
                                    <h2 className="text-xl font-black text-slate-900 mb-1">{selectedTeacher.full_name}</h2>
                                    <p className="text-sm font-mono text-slate-500 mb-4">{selectedTeacher.teacher_id}</p>

                                    <div className="w-full space-y-3">
                                        <div className="bg-white p-3.5 rounded-2xl border border-slate-200 shadow-sm">
                                            <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-1">Overall Rating</p>
                                            <div className="flex items-end gap-2">
                                                <span className="text-4xl font-black text-slate-900">{selectedTeacher.average_rating == null ? 'Unavailable' : selectedTeacher.average_rating.toFixed(2)}</span>
                                                {selectedTeacher.average_rating != null && <span className="text-slate-400 font-bold mb-1">/ 5.0</span>}
                                            </div>
                                            {selectedTeacher.response_count > 0 ? <details className="group mt-3 border-t border-slate-100 pt-2">
                                                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-1 text-xs font-bold text-indigo-600 hover:text-indigo-800 [&::-webkit-details-marker]:hidden">
                                                    <span>Why this rating?</span>
                                                    <ChevronDown size={15} className="shrink-0 transition-transform group-open:rotate-180" />
                                                </summary>
                                                <div className="mt-2 space-y-2.5 text-left">
                                                    <div className="divide-y divide-slate-100 rounded-xl border border-slate-100 bg-slate-50/70 px-3">
                                                        <div className="flex items-center justify-between gap-3 py-2">
                                                            <span className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600"><Star size={12} className="text-amber-500" />Average Score</span>
                                                            <span className="text-xs font-bold tabular-nums text-slate-900">{selectedTeacher.average_rating?.toFixed(2) ?? 'Unavailable'}{selectedTeacher.average_rating != null ? ' / 5.0' : ''}</span>
                                                        </div>
                                                        <div className="flex items-center justify-between gap-3 py-2">
                                                            <span className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600"><Activity size={12} className="text-slate-400" />Standard Deviation</span>
                                                            <span className="text-xs font-bold tabular-nums text-slate-900">{selectedTeacher.std_deviation != null ? selectedTeacher.std_deviation.toFixed(2) : 'Unavailable'}</span>
                                                        </div>
                                                        <div className="flex items-center justify-between gap-3 py-2">
                                                            <span className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600"><Target size={12} className="text-indigo-400" />Rating Consistency</span>
                                                            <span className="text-xs font-bold text-slate-900 text-right">
                                                                {selectedTeacher.rating_consistency ?? 'Unavailable'}
                                                                {selectedTeacher.consistency_threshold != null && selectedTeacher.rating_consistency
                                                                    ? <span className="block text-[10px] font-medium text-slate-500">σ ≤ {selectedTeacher.consistency_threshold.toFixed(2)} is high</span>
                                                                    : null}
                                                            </span>
                                                        </div>
                                                        <div className="flex items-center justify-between gap-3 py-2">
                                                            <span className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600"><Award size={12} className="text-emerald-500" />Final Classification</span>
                                                            <span className={cn(
                                                                "text-xs font-black",
                                                                selectedTeacher.category === 'Excellent' ? 'text-emerald-700' :
                                                                    selectedTeacher.category === 'Good' ? 'text-blue-700' :
                                                                        selectedTeacher.category === 'Insufficient Data' ? 'text-purple-700' : 'text-rose-700'
                                                            )}>{selectedTeacher.category}</span>
                                                        </div>
                                                    </div>
                                                    {selectedTeacher.minimum_responses != null && (
                                                        <p className="text-[10px] font-medium text-slate-500">
                                                            {selectedTeacher.response_count} responses · {selectedTeacher.minimum_responses} required for classification
                                                        </p>
                                                    )}
                                                    <div className="rounded-xl border border-indigo-100 bg-indigo-50/70 p-3">
                                                        <p className="mb-1 text-[9px] font-black uppercase tracking-wider text-indigo-500">Rating explanation</p>
                                                        <p className="text-xs leading-relaxed text-slate-600">
                                                            {selectedTeacher.category_explanation || `The classification is ${selectedTeacher.category}. A detailed explanation is unavailable for this report.`}
                                                        </p>
                                                    </div>
                                                </div>
                                            </details> : <p className="mt-3 border-t border-slate-100 pt-3 text-left text-sm text-slate-500">No feedback responses were received for this teacher during the selected reporting period.</p>}
                                        </div>

                                        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
                                            <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-1">Total Feedbacks</p>
                                            <div className="flex items-center gap-2">
                                                <MessageSquare className="text-indigo-500" size={20} />
                                                <span className="text-xl font-black text-slate-900">{selectedTeacher.response_count}</span>
                                            </div>
                                        </div>

                                        <div className={cn(
                                            "p-4 rounded-2xl border font-black uppercase tracking-widest text-xs text-center",
                                            selectedTeacher.category === 'Excellent' ? "bg-emerald-50 text-emerald-700 border-emerald-200" :
                                                selectedTeacher.category === 'Good' ? "bg-blue-50 text-blue-700 border-blue-200" :
                                                    selectedTeacher.category === 'Insufficient Data' ? "bg-purple-50 text-purple-700 border-purple-200" :
                                                        selectedTeacher.category === 'No Feedback' ? "bg-slate-100 text-slate-600 border-slate-200" : "bg-rose-50 text-rose-700 border-rose-200"
                                        )}>
                                            {selectedTeacher.category}
                                        </div>
                                    </div>
                                </div>
                            </div>

                            {/* Right Content: Detailed Stats */}
                            <div className="min-h-0 flex flex-1 flex-col p-5 md:p-8 overflow-y-auto overscroll-contain [scrollbar-width:thin] [scrollbar-color:#cbd5e1_transparent]">
                                <div className="order-0 mb-6 flex justify-between items-start">
                                    <div>
                                        <h3 className="text-xl font-black text-slate-900">Teacher Performance Report</h3>
                                        <p className="text-sm text-slate-500">Overall summary and subject-level analysis</p>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <button
                                            onClick={() => handleExportTeacherPDF(selectedTeacher)}
                                            className="flex items-center gap-1.5 px-3 py-2 bg-indigo-50 text-indigo-600 rounded-xl hover:bg-indigo-100 transition-all font-bold text-xs active:scale-95 border border-indigo-100"
                                        >
                                            <FileDown size={15} />
                                            Export PDF
                                        </button>
                                        <button
                                            onClick={() => handleExportTeacherDOC(selectedTeacher)}
                                            className="flex items-center gap-1.5 px-3 py-2 bg-blue-50 text-blue-600 rounded-xl hover:bg-blue-100 transition-all font-bold text-xs active:scale-95 border border-blue-100"
                                        >
                                            <FileText size={15} />
                                            Export DOC
                                        </button>
                                        <button
                                            onClick={() => setSelectedTeacher(null)}
                                            className="p-2 bg-slate-100 text-slate-400 rounded-xl hover:bg-slate-200 hover:text-slate-600 transition-all"
                                        >
                                            <X size={20} />
                                        </button>
                                    </div>
                                </div>

                                {/* Radar Chart for Parameters */}
                                <section className="order-2">
                                    <div className="mb-3">
                                        <h3 className="text-lg font-black text-slate-900">Overall Performance Breakdown</h3>
                                        <p className="text-sm text-slate-500">Combined scores across all subjects and 10 evaluation parameters</p>
                                    </div>
                                {selectedTeacher.response_count > 0 ? <>
                                <div className="h-[400px] w-full mb-8 bg-gradient-to-br from-slate-50/50 to-indigo-50/20 rounded-3xl p-4 border border-slate-100 shadow-inner">
                                    <ResponsiveContainer width="100%" height="100%">
                                        <RadarChart cx="50%" cy="50%" outerRadius="80%" data={getRadarData(selectedTeacher)}>
                                            <PolarGrid stroke="#e2e8f0" />
                                            <PolarAngleAxis
                                                dataKey="subject"
                                                tick={{ fill: '#64748b', fontSize: 10, fontWeight: 700 }}
                                            />
                                            <PolarRadiusAxis angle={30} domain={[0, 5]} hide />
                                            <Radar
                                                name={selectedTeacher.full_name}
                                                dataKey="A"
                                                stroke={COLORS[selectedTeacher.category as keyof typeof COLORS]}
                                                fill={COLORS[selectedTeacher.category as keyof typeof COLORS]}
                                                fillOpacity={0.6}
                                            />
                                            <Tooltip
                                                contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1)' }}
                                            />
                                        </RadarChart>
                                    </ResponsiveContainer>
                                </div>

                                {/* Parameter List */}
                                <div className="flex flex-col gap-3">
                                    {Object.entries(selectedTeacher.question_stats).map(([key, value]) => (
                                        <div key={key} className="flex items-center gap-4 p-4 bg-white rounded-xl border border-slate-100 hover:border-indigo-200 hover:shadow-sm transition-all duration-200 group/card">
                                            {/* Score Badge */}
                                            <div className={cn(
                                                "flex-shrink-0 w-12 h-12 rounded-xl flex items-center justify-center text-lg font-black border-2",
                                                getRatingPresentation(value).scoreClass
                                            )}>
                                                {value}
                                            </div>
                                            {/* Labels */}
                                            <div className="flex-1 min-w-0">
                                                <p className="text-sm font-black text-slate-800 leading-tight">
                                                    {QUESTION_SHORT_LABELS[key]}
                                                </p>
                                                <p className="text-xs text-slate-400 font-medium mt-0.5 leading-snug">
                                                    {QUESTION_LABELS[key]}
                                                </p>
                                                <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                                                    {(() => {
                                                        const rating = getRatingPresentation(value);
                                                        return (
                                                            <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full border", rating.badgeClass)}>
                                                                {rating.category}
                                                            </span>
                                                        );
                                                    })()}
                                                </div>
                                            </div>
                                            {/* Score bar */}
                                            <div className="flex-shrink-0 w-20 h-2 bg-slate-100 rounded-full overflow-hidden">
                                                <div
                                                    className={cn("h-full rounded-full transition-all", getRatingPresentation(value).progressClass)}
                                                    style={{ width: `${(value / 5) * 100}%` }}
                                                />
                                            </div>
                                        </div>
                                    ))}
                                </div>
                                </> : <div className="flex min-h-56 flex-col items-center justify-center gap-3 rounded-2xl border border-slate-200 bg-slate-50 p-6 text-center text-slate-500">
                                    <MessageSquare size={32} className="text-slate-400" />
                                    <p className="max-w-md text-sm">This report is unavailable because no feedback responses were received for this teacher during the selected period.</p>
                                </div>}
                                </section>

                                {/* Subject-wise analysis */}
                                <section className="order-1 mt-1 border-b border-slate-200 pb-7">
                                    <div className="mb-4">
                                        <h3 className="text-xl font-black text-slate-900">Subject-wise Performance</h3>
                                        <p className="mt-1 text-sm text-slate-500">Compare each subject independently to spot areas that need attention.</p>
                                    </div>
                                    <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
                                        <div className="rounded-xl border border-emerald-100 bg-emerald-50/70 p-3"><p className="text-[10px] font-bold uppercase tracking-wide text-emerald-700">Subjects with feedback</p><p className="mt-1 text-xl font-black text-emerald-800">{selectedTeacher.subjects_with_feedback_count ?? 0}</p></div>
                                        <div className="rounded-xl border border-amber-100 bg-amber-50/70 p-3"><p className="text-[10px] font-bold uppercase tracking-wide text-amber-700">Insufficient responses</p><p className="mt-1 text-xl font-black text-amber-800">{selectedTeacher.subjects_with_insufficient_feedback_count ?? 0}</p></div>
                                        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3"><p className="text-[10px] font-bold uppercase tracking-wide text-slate-600">Subjects without feedback</p><p className="mt-1 text-xl font-black text-slate-700">{selectedTeacher.subjects_without_feedback_count ?? 0}</p></div>
                                    </div>

                                    {(selectedTeacher.subject_performance?.length ?? 0) > 0 ? (
                                        <>
                                            <div className="mb-5 rounded-2xl border border-slate-100 bg-slate-50/70 p-4">
                                                <div className="mb-2 flex items-center justify-between gap-3">
                                                    <h4 className="text-sm font-bold text-slate-700">Subject Performance Comparison</h4>
                                                    <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Average rating / 5.0</span>
                                                </div>
                                                <div style={{ height: Math.max(150, (selectedTeacher.subject_performance?.length ?? 0) * 48) }} className="w-full">
                                                    <ResponsiveContainer width="100%" height="100%">
                                                        <BarChart
                                                            data={selectedTeacher.subject_performance}
                                                            layout="vertical"
                                                            margin={{ top: 4, right: 18, left: 8, bottom: 4 }}
                                                        >
                                                            <CartesianGrid horizontal={false} stroke="#e2e8f0" />
                                                            <XAxis type="number" domain={[0, 5]} tick={{ fill: '#64748b', fontSize: 10 }} />
                                                            <YAxis type="category" dataKey="subject_name" width={118} tick={{ fill: '#475569', fontSize: 10, fontWeight: 600 }} />
                                                            <Tooltip
                                                                formatter={(value) => [`${Number(value ?? 0).toFixed(2)} / 5.0`, 'Average rating']}
                                                                labelFormatter={(label, payload) => payload?.[0]?.payload?.subject_code ? `${label} (${payload[0].payload.subject_code})` : label}
                                                                contentStyle={{ borderRadius: 12, border: '1px solid #e2e8f0', boxShadow: '0 8px 20px -8px rgba(15,23,42,.2)' }}
                                                            />
                                                            <Bar dataKey="average_rating" name="Average rating" radius={[0, 6, 6, 0]} maxBarSize={24}>
                                                                {(selectedTeacher.subject_performance ?? []).map((subject) => (
                                                                    <Cell key={subject.subject_code} fill={COLORS[subject.category] ?? '#64748b'} />
                                                                ))}
                                                            </Bar>
                                                        </BarChart>
                                                    </ResponsiveContainer>
                                                </div>
                                            </div>

                                            <div className="space-y-3">
                                                {(selectedTeacher.subject_performance ?? []).map((subject) => (
                                                    <details key={subject.subject_code} className="group rounded-2xl border border-slate-200 bg-white shadow-sm open:border-indigo-200">
                                                        <summary className="flex cursor-pointer list-none items-center justify-between gap-4 p-4 [&::-webkit-details-marker]:hidden">
                                                            <div className="min-w-0">
                                                                <div className="flex flex-wrap items-center gap-2">
                                                                    <span className="font-bold text-slate-800">{subject.subject_name}</span>
                                                                    <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-500">{subject.subject_code}</span>
                                                                </div>
                                                                <span className="mt-1 block text-xs text-slate-500">{subject.response_count} feedback responses</span>
                                                            </div>
                                                            <div className="flex shrink-0 items-center gap-3">
                                                                <div className="text-right">
                                                                    <span className="block text-lg font-black tabular-nums text-slate-900">{subject.average_rating.toFixed(2)}<span className="text-xs font-bold text-slate-400"> / 5.0</span></span>
                                                                    <span className={cn("text-[10px] font-bold", subject.category === 'Excellent' ? 'text-emerald-700' : subject.category === 'Good' ? 'text-blue-700' : subject.category === 'Insufficient Data' ? 'text-purple-700' : 'text-rose-700')}>{subject.category}</span>
                                                                </div>
                                                                <ChevronDown size={16} className="text-slate-400 transition-transform group-open:rotate-180" />
                                                            </div>
                                                        </summary>
                                                        <div className="border-t border-slate-100 px-4 pb-4 pt-3">
                                                            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                                                                <div className="rounded-lg bg-slate-50 p-2"><p className="text-[10px] text-slate-500">Average</p><p className="text-sm font-bold text-slate-800">{subject.average_rating.toFixed(2)} / 5.0</p></div>
                                                                <div className="rounded-lg bg-slate-50 p-2"><p className="text-[10px] text-slate-500">Std. deviation</p><p className="text-sm font-bold text-slate-800">{subject.std_deviation != null ? subject.std_deviation.toFixed(2) : 'Unavailable'}</p></div>
                                                                <div className="rounded-lg bg-slate-50 p-2"><p className="text-[10px] text-slate-500">Consistency</p><p className="text-sm font-bold text-slate-800">{subject.rating_consistency}</p></div>
                                                                <div className="rounded-lg bg-slate-50 p-2"><p className="text-[10px] text-slate-500">Responses</p><p className="text-sm font-bold text-slate-800">{subject.response_count} / {subject.minimum_responses} required</p></div>
                                                            </div>
                                                            <details className="mt-3 rounded-xl border border-indigo-100 bg-indigo-50/60 p-3">
                                                                <summary className="cursor-pointer text-xs font-bold text-indigo-700">Why this rating?</summary>
                                                                <p className="mt-2 text-xs leading-relaxed text-slate-600">{subject.category_explanation}</p>
                                                            </details>
                                                            <details className="mt-2 rounded-xl border border-slate-100 bg-white p-3">
                                                                <summary className="cursor-pointer text-xs font-bold text-slate-700">View the 10 evaluation parameters</summary>
                                                                {subject.response_count > 0 ? (
                                                                    <div className="mt-3 space-y-2">
                                                                        {Object.entries(subject.question_stats).map(([key, value]) => {
                                                                            const rating = getRatingPresentation(value);
                                                                            return (
                                                                                <div key={key} className="flex items-center justify-between gap-3 border-b border-slate-100 py-2 last:border-0">
                                                                                    <div className="min-w-0">
                                                                                        <p className="text-xs font-semibold text-slate-700">{QUESTION_SHORT_LABELS[key] || key}</p>
                                                                                        <p className="truncate text-[10px] text-slate-400">{QUESTION_LABELS[key] || key}</p>
                                                                                    </div>
                                                                                    <div className="flex shrink-0 items-center gap-2">
                                                                                        <span className="text-xs font-bold tabular-nums text-slate-800">{value.toFixed(2)}</span>
                                                                                        <span className={cn('rounded-full border px-2 py-0.5 text-[9px] font-bold', rating.badgeClass)}>{rating.category}</span>
                                                                                    </div>
                                                                                </div>
                                                                            );
                                                                        })}
                                                                    </div>
                                                                ) : (
                                                                    <p className="mt-2 text-xs text-slate-500">No feedback was received for this subject in the selected period.</p>
                                                                )}
                                                            </details>
                                                        </div>
                                                    </details>
                                                ))}
                                            </div>
                                        </>
                                    ) : (
                                        <p className="rounded-xl border border-slate-100 bg-slate-50 p-4 text-sm text-slate-500">No subjects have enough responses for the performance comparison in this reporting period.</p>
                                    )}
                                    {(selectedTeacher.subjects_with_insufficient_feedback?.length ?? 0) > 0 && (
                                        <details className="group mt-4 rounded-2xl border border-amber-200 bg-amber-50/50">
                                            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-4 text-sm font-bold text-amber-900 [&::-webkit-details-marker]:hidden">
                                                <span>Subjects with insufficient feedback ({selectedTeacher.subjects_with_insufficient_feedback_count})</span>
                                                <ChevronDown size={16} className="transition-transform group-open:rotate-180" />
                                            </summary>
                                            <div className="space-y-2 border-t border-amber-100 p-4">
                                                {(selectedTeacher.subjects_with_insufficient_feedback ?? []).map((subject) => (
                                                    <div key={subject.subject_code} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white p-3 text-sm">
                                                        <span className="font-semibold text-slate-800">{subject.subject_name} <span className="font-mono text-xs text-slate-500">({subject.subject_code})</span></span>
                                                        <span className="text-xs text-amber-800">{subject.response_count} of {subject.minimum_responses} required responses · no rating shown</span>
                                                    </div>
                                                ))}
                                            </div>
                                        </details>
                                    )}
                                    {(selectedTeacher.subjects_without_feedback?.length ?? 0) > 0 && (
                                        <details className="group mt-3 rounded-2xl border border-slate-200 bg-slate-50">
                                            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-4 text-sm font-bold text-slate-800 [&::-webkit-details-marker]:hidden">
                                                <span>Subjects Without Feedback ({selectedTeacher.subjects_without_feedback_count})</span>
                                                <ChevronDown size={16} className="transition-transform group-open:rotate-180" />
                                            </summary>
                                            <div className="border-t border-slate-200 p-4">
                                                <p className="mb-3 text-sm text-slate-600">{noFeedbackMessage}</p>
                                                <p className="mb-3 text-xs text-slate-500">{selectedTeacher.pending_allocations_count ?? selectedTeacher.subjects_without_feedback?.length ?? 0} pending class allocations. These subjects are excluded from the performance comparison.</p>
                                                <div className="space-y-4">
                                                    {pendingAllocationGroups.map((group) => (
                                                        <div key={group.subject_code}>
                                                            <h4 className="mb-2 text-sm font-bold text-slate-800">{group.subject_name} <span className="font-mono text-xs text-slate-500">({group.subject_code})</span></h4>
                                                            <div className="space-y-2">
                                                                {group.allocations.map((allocation) => (
                                                                    <div key={allocation.allocation_id} className="flex flex-col gap-3 rounded-xl border border-slate-100 bg-white p-3 sm:flex-row sm:items-center sm:justify-between">
                                                                        <div className="text-sm text-slate-700">
                                                                            <p>{allocation.branch} · Year {allocation.year} · Semester {allocation.semester} · Section {allocation.section}</p>
                                                                            <p className="mt-1 text-xs text-slate-500">Academic Session: {allocation.academic_session} · {allocation.teacher_name} ({allocation.teacher_id})</p>
                                                                            <span className="mt-2 inline-block rounded-full bg-amber-50 px-2 py-1 text-xs font-bold text-amber-800">Feedback Pending</span>
                                                                        </div>
                                                                        <button type="button" onClick={() => goToAccessControl(allocation)} className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700">
                                                                            <ExternalLink size={14} /> Create Feedback Link
                                                                        </button>
                                                                    </div>
                                                                ))}
                                                            </div>
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                        </details>
                                    )}
                                </section>
                            </div>
                        </motion.div>
                    </div>
                )}
            </AnimatePresence>
        </div>
    );
}
