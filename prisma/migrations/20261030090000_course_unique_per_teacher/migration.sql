-- ADR 0014: 강좌 중복 기준에 교사를 넣는다. 두 교사가 같은 학년도·과목·학년·반의 강좌를 각자 열 수 있다.
-- 기존 키보다 느슨해지므로 기존 데이터는 그대로 새 키를 만족한다.
DROP INDEX "courses_school_year_id_subject_grade_class_no_key";

CREATE UNIQUE INDEX "courses_year_teacher_subject_grade_class_key" ON "courses"("school_year_id", "teacher_id", "subject", "grade", "class_no");
