-- ADR 0038(이슈 297): 교사가 같은 학생으로 묶은 행. 복합 FK로 다른 교사·다른 학년도의 강좌와는 묶이지 않는다.
-- CreateTable
CREATE TABLE "student_links" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "teacher_id" UUID NOT NULL,
    "school_year_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "student_link_members" (
    "student_id" UUID NOT NULL,
    "link_id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "school_year_id" UUID NOT NULL,

    CONSTRAINT "student_link_members_pkey" PRIMARY KEY ("student_id")
);

-- CreateIndex
CREATE INDEX "student_links_teacher_id_idx" ON "student_links"("teacher_id");

-- CreateIndex
CREATE UNIQUE INDEX "student_links_id_teacher_id_school_year_id_key" ON "student_links"("id", "teacher_id", "school_year_id");

-- CreateIndex
CREATE UNIQUE INDEX "student_link_members_link_id_course_id_key" ON "student_link_members"("link_id", "course_id");

-- CreateIndex
CREATE UNIQUE INDEX "courses_id_teacher_id_school_year_id_key" ON "courses"("id", "teacher_id", "school_year_id");

-- CreateIndex
CREATE UNIQUE INDEX "students_id_course_id_key" ON "students"("id", "course_id");

-- AddForeignKey
ALTER TABLE "student_link_members" ADD CONSTRAINT "student_link_members_link_id_teacher_id_school_year_id_fkey" FOREIGN KEY ("link_id", "teacher_id", "school_year_id") REFERENCES "student_links"("id", "teacher_id", "school_year_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "student_link_members" ADD CONSTRAINT "student_link_members_course_id_teacher_id_school_year_id_fkey" FOREIGN KEY ("course_id", "teacher_id", "school_year_id") REFERENCES "courses"("id", "teacher_id", "school_year_id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "student_link_members" ADD CONSTRAINT "student_link_members_student_id_course_id_fkey" FOREIGN KEY ("student_id", "course_id") REFERENCES "students"("id", "course_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
