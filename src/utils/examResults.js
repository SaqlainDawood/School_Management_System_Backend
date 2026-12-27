// The only place marks become percentages, grades, pass/fail and positions.

export const DEFAULT_BANDS = [
  { grade: 'A+', min: 90, description: 'Outstanding' },
  { grade: 'A', min: 80, description: 'Excellent' },
  { grade: 'B', min: 70, description: 'Very good' },
  { grade: 'C', min: 60, description: 'Good' },
  { grade: 'D', min: 50, description: 'Satisfactory' },
  { grade: 'F', min: 0, description: 'Fail' },
];

export const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Percentages are rounded to 2 places, then matched to the highest band they reach. */
export const gradeFor = (percentage, bands) =>
  [...bands].sort((a, b) => b.min - a.min).find((b) => percentage >= b.min)?.grade || '';

export const validateBands = (bands) => {
  if (!Array.isArray(bands) || bands.length < 2) return 'Add at least two grades';
  if (bands.some((b) => !String(b.grade || '').trim() || !Number.isFinite(Number(b.min)) || b.min === '')) return 'Every grade needs a name and a minimum percentage';
  if (bands.some((b) => b.min < 0 || b.min > 100)) return 'Minimum percentages must be between 0 and 100';
  if (new Set(bands.map((b) => Number(b.min))).size !== bands.length) return 'Two grades cannot start at the same percentage';
  if (new Set(bands.map((b) => String(b.grade).trim().toUpperCase())).size !== bands.length) return 'Grade names must be unique';
  if (!bands.some((b) => Number(b.min) === 0)) return 'The lowest grade must start at 0';
  return '';
};

/**
 * @param papers  [{ _id, subjectName, totalMarks, passingMarks, marks: Map<studentId, mark> }]
 * @returns one result per student. Policy:
 *  - failing any subject fails the examination, whatever the overall percentage
 *  - an absent subject makes the result "incomplete": no percentage, grade or position
 *  - exempt subjects are left out of the totals
 */
export const computeResults = (students, papers, bands, { withPosition = false } = {}) => {
  const failGrade = [...bands].sort((a, b) => a.min - b.min)[0].grade;
  const results = students.map((student) => {
    const subjects = papers.map((p) => {
      const mark = p.marks.get(String(student._id));
      const base = { subject: p.subjectName, total: p.totalMarks, passing: p.passingMarks, remarks: mark?.remarks || '' };
      if (mark?.status !== 'present') {
        return { ...base, status: mark?.status || 'pending', obtained: null, percentage: null, grade: '' };
      }
      const percentage = round2((mark.obtained / p.totalMarks) * 100);
      const passed = mark.obtained >= p.passingMarks;
      return {
        ...base,
        status: passed ? 'pass' : 'fail',
        obtained: mark.obtained,
        percentage,
        grade: passed ? gradeFor(percentage, bands) : failGrade,
      };
    });
    const counted = subjects.filter((s) => s.status !== 'exempt');
    const incomplete = counted.length === 0 || counted.some((s) => s.status === 'absent' || s.status === 'pending');
    const total = counted.reduce((n, s) => n + s.total, 0);
    const obtained = round2(counted.reduce((n, s) => n + (s.obtained || 0), 0));
    const percentage = incomplete ? null : round2((obtained / total) * 100);
    const failed = counted.some((s) => s.status === 'fail');
    return {
      studentId: String(student._id),
      admissionNo: student.studentId,
      rollNumber: student.rollNumber,
      name: student.name,
      subjects,
      total,
      obtained,
      percentage,
      grade: incomplete ? '' : failed ? failGrade : gradeFor(percentage, bands),
      result: incomplete ? 'incomplete' : failed ? 'fail' : 'pass',
      position: null,
    };
  });
  if (withPosition) {
    // Competition ranking (1, 2, 2, 4) among students who passed everything
    const ranked = results.filter((r) => r.result === 'pass').sort((a, b) => b.percentage - a.percentage);
    ranked.forEach((r, i) => {
      r.position = i > 0 && ranked[i - 1].percentage === r.percentage ? ranked[i - 1].position : i + 1;
    });
  }
  return results;
};
