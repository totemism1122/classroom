// 시드의 수업 내용: 수업자료 글, 소단원, 문항. 모두 기존 서비스 함수(교사 쪽: 소유 강좌 확인·렌더·blob 참조 규칙을 거친다)로 만든다.
// 서비스는 teacherId·courseId만 받으므로 세션 없이 부른다. 파일 등록(seedBlob)과 링크(seed-links.ts)만 이 스크립트 쪽 부품이다.
import type { MaterialCategory, ProblemDifficulty } from "@/generated/prisma/enums";
import { attachBlob, attachLink, createMaterial } from "@/modules/materials/service";
import { createProblem } from "@/modules/problems/problems";
import { createUnit, updateUnit } from "@/modules/problems/units";
import { seedBlob } from "./seed-files";
import type { SeedLinks } from "./seed-links";

const tex = String.raw; // 수식의 역슬래시를 그대로 쓴다

type Owner = { teacherId: string; courseId: string };
export type SeedContentCounts = { materials: number; files: number; units: number; problems: number };

// ---- 수업자료 ----

type FileSeed =
  | { fixture: string; name: string; preview?: string } // 샘플 파일. preview는 변환본(pdf)으로 붙일 미리 만든 pdf
  | { link: keyof SeedLinks; title: string };
type MaterialSeed = { category: MaterialCategory; title: string; bodyMd: string; pinned?: boolean; published?: boolean; files: FileSeed[] };

const OWNER_MATERIALS: MaterialSeed[] = [
  {
    category: "document",
    title: "수업 안내와 사용법",
    pinned: true,
    bodyMd: tex`## 수업 안내

이 사이트에서 수업 자료와 연습문제를 확인합니다.

- **자료**: 학습지·영상·문서가 모여 있습니다.
- **연습문제**: 소단원마다 하·중·상 문항이 있고, 풀어 본 뒤 정답을 확인합니다.

이차함수의 일반형은 $y=ax^2+bx+c$ 입니다. 아래 파일이 또렷하게 보이는지 먼저 확인하세요.`,
    files: [{ fixture: "hangul-check.pdf", name: "한글 표시 확인.pdf" }],
  },
  {
    category: "document",
    title: "함수와 그래프 학습지",
    bodyMd: tex`이차함수 $y=a(x-p)^2+q$ 의 꼭짓점은 $(p,\,q)$ 입니다.

학습지를 풀고, 정리 노트(docx)로 개념을 확인하세요.`,
    files: [
      { fixture: "worksheet.pdf", name: "함수와 그래프 학습지.pdf" },
      { fixture: "lesson-notes.docx", name: "이차함수 정리.docx", preview: "lesson-notes.pdf" },
    ],
  },
  {
    category: "document",
    title: "수행평가 성적 산출표",
    bodyMd: "수행평가 점수를 합산하는 방법을 정리한 표입니다.",
    files: [{ fixture: "score-table.xlsx", name: "수행평가 성적 산출표.xlsx", preview: "score-table.pdf" }],
  },
  {
    category: "document",
    title: "도형의 방정식 단원 계획안",
    bodyMd: "한글 파일(hwp)과 같은 내용의 pdf를 함께 올렸습니다. hwp는 내려받아 한글에서 열고, pdf는 바로 볼 수 있습니다.",
    files: [
      { fixture: "unit-plan.hwp", name: "단원 계획안.hwp" },
      { fixture: "unit-plan.pdf", name: "단원 계획안.pdf" },
    ],
  },
  {
    category: "video",
    title: "수업 영상",
    bodyMd: "수업 때 함께 보는 영상입니다. 유튜브는 광고 없는 임베드(youtube-nocookie)로, Vimeo는 플레이어로 재생됩니다.",
    files: [
      { link: "youtube", title: "영상 (유튜브)" },
      { link: "vimeo", title: "영상 (Vimeo)" },
    ],
  },
  {
    category: "document",
    title: "구글 문서·시트·슬라이드",
    bodyMd: "구글 문서, 시트, 슬라이드 링크입니다. 학생 화면에서 바로 열립니다.",
    files: [
      { link: "document", title: "구글 문서" },
      { link: "sheet", title: "구글 시트" },
      { link: "slides", title: "구글 슬라이드" },
    ],
  },
  {
    category: "document",
    title: "다음 주 수업 예고 (작성 중)",
    published: false,
    bodyMd: "아직 공개하지 않은 글입니다. 교사 화면에만 보이고 학생에게는 보이지 않습니다.",
    files: [],
  },
];

/** 교사 2: 라이브러리 복사 시연용. 교사 1이 이 글을 복사해 갈 수 있다. */
const OTHER_MATERIALS: MaterialSeed[] = [
  {
    category: "video",
    title: "집합 개념 정리 (복사 시연용)",
    bodyMd: tex`집합 $A$, $B$의 합집합 $A\cup B$와 교집합 $A\cap B$를 정리한 자료입니다.

$$n(A\cup B)=n(A)+n(B)-n(A\cap B)$$`,
    files: [
      { fixture: "worksheet.pdf", name: "집합 개념 정리.pdf" },
      { link: "youtube", title: "영상 (유튜브)" },
    ],
  },
];

// ---- 소단원과 문항 ----

const FIGURE = "<<그림>>";
const PARAGRAPH = "\n\n"; // String.raw 안에서는 \n이 글자 그대로라 변수로 둔다
type ProblemSeed = { difficulty: ProblemDifficulty; bodyMd: string; answerMd: string; solutionMd: string; published?: boolean };
type UnitSeed = {
  chapter: string;
  section: string;
  title: string;
  /** 해설 공개 설정: 소단원마다 다르게 둔다 */
  solutionVisible: Record<ProblemDifficulty, boolean>;
  /** 문항 그림(샘플 png)과 설명. 문항의 <<그림>> 자리에 들어간다 */
  figure?: { fixture: string; alt: string };
  problems: ProblemSeed[];
};

const OWNER_UNITS: UnitSeed[] = [
  {
    chapter: "Ⅰ. 다항식",
    section: "1. 다항식의 연산",
    title: "다항식의 덧셈과 곱셈",
    solutionVisible: { low: true, mid: true, high: true },
    problems: [
      {
        difficulty: "low",
        bodyMd: tex`다항식 $A=3x^2+2x-1$, $B=x^2-4x+5$에 대하여 $A+B$를 구하시오.`,
        answerMd: tex`$4x^2-2x+4$`,
        solutionMd: tex`같은 차수의 항끼리 더한다.

$(3x^2+x^2)+(2x-4x)+(-1+5)=4x^2-2x+4$`,
      },
      {
        difficulty: "low",
        bodyMd: tex`$(x+2)(x-3)$을 전개하시오.`,
        answerMd: tex`$x^2-x-6$`,
        solutionMd: tex`$(x+2)(x-3)=x^2-3x+2x-6=x^2-x-6$`,
      },
      {
        difficulty: "mid",
        bodyMd: tex`$(2x-1)^2$을 전개하시오.`,
        answerMd: tex`$4x^2-4x+1$`,
        solutionMd: tex`곱셈 공식 $(a-b)^2=a^2-2ab+b^2$에서 $a=2x$, $b=1$이다.

$$(2x-1)^2=4x^2-4x+1$$`,
      },
      {
        difficulty: "mid",
        bodyMd: tex`$x+y=3$, $xy=2$일 때 $x^3+y^3$의 값을 구하시오.`,
        answerMd: tex`$9$`,
        solutionMd: tex`$x^3+y^3=(x+y)^3-3xy(x+y)$이므로 $3^3-3\cdot 2\cdot 3=27-18=9$이다.`,
      },
      {
        difficulty: "high",
        bodyMd: tex`$(x^2+x+1)(x^2-x+1)$을 전개하시오.`,
        answerMd: tex`$x^4+x^2+1$`,
        solutionMd: tex`$(x^2+1)^2-x^2=x^4+2x^2+1-x^2=x^4+x^2+1$`,
      },
    ],
  },
  {
    chapter: "Ⅱ. 방정식과 부등식",
    section: "1. 이차방정식과 이차함수",
    title: "이차방정식과 이차함수",
    solutionVisible: { low: true, mid: true, high: false },
    figure: { fixture: "quadratic-graph.png", alt: "이차함수 y=x²-2x-3의 그래프" },
    problems: [
      {
        difficulty: "low",
        bodyMd: tex`이차방정식 $x^2-5x+6=0$을 푸시오.`,
        answerMd: tex`$x=2$ 또는 $x=3$`,
        solutionMd: tex`$x^2-5x+6=(x-2)(x-3)=0$이므로 $x=2$ 또는 $x=3$이다.`,
      },
      {
        difficulty: "mid",
        bodyMd: tex`그림은 이차함수 $y=x^2-2x-3$의 그래프이다. 그래프가 $x$축과 만나는 두 점의 $x$좌표를 구하시오.${PARAGRAPH}${FIGURE}`,
        answerMd: tex`$x=-1$, $x=3$`,
        solutionMd: tex`$x^2-2x-3=(x+1)(x-3)=0$이므로 $x=-1$ 또는 $x=3$이다.`,
      },
      {
        difficulty: "mid",
        bodyMd: tex`이차방정식 $x^2+2x+k=0$이 중근을 가질 때 상수 $k$의 값을 구하시오.`,
        answerMd: tex`$k=1$`,
        solutionMd: tex`중근을 가지려면 판별식 $D=0$이어야 한다.

$$\frac{D}{4}=1-k=0 \quad\Rightarrow\quad k=1$$`,
      },
      {
        difficulty: "high",
        bodyMd: tex`이차방정식 $x^2-3x+1=0$의 두 근을 $\alpha$, $\beta$라 할 때 $\alpha^2+\beta^2$의 값을 구하시오.`,
        answerMd: tex`$7$`,
        solutionMd: tex`근과 계수의 관계에서 $\alpha+\beta=3$, $\alpha\beta=1$이다.

$$\alpha^2+\beta^2=(\alpha+\beta)^2-2\alpha\beta=3^2-2\cdot 1=7$$`,
      },
      {
        difficulty: "high",
        published: false, // 작성 중인 문항: 교사 화면에만 보인다
        bodyMd: tex`이차함수 $y=-x^2+4x$의 최댓값을 구하시오.`,
        answerMd: tex`$4$`,
        solutionMd: tex`$y=-(x-2)^2+4$이므로 $x=2$일 때 최댓값 $4$를 갖는다.`,
      },
    ],
  },
  {
    chapter: "Ⅲ. 도형의 방정식",
    section: "1. 평면좌표",
    title: "두 점 사이의 거리",
    solutionVisible: { low: false, mid: false, high: false },
    figure: { fixture: "distance-figure.png", alt: "좌표평면 위의 세 점 A, B, C" },
    problems: [
      {
        difficulty: "low",
        bodyMd: tex`두 점 $A(1,\,2)$, $B(4,\,6)$ 사이의 거리를 구하시오.`,
        answerMd: tex`$5$`,
        solutionMd: tex`$\overline{AB}=\sqrt{(4-1)^2+(6-2)^2}=\sqrt{25}=5$`,
      },
      {
        difficulty: "mid",
        bodyMd: tex`그림과 같이 좌표평면 위에 세 점 $A(0,\,0)$, $B(4,\,0)$, $C(4,\,3)$이 있다. 선분 $AC$의 길이를 구하시오.${PARAGRAPH}${FIGURE}`,
        answerMd: tex`$5$`,
        solutionMd: tex`삼각형 $ABC$는 $\angle B=90^\circ$인 직각삼각형이다.

$$\overline{AC}=\sqrt{4^2+3^2}=5$$

${FIGURE}`,
      },
      {
        difficulty: "mid",
        bodyMd: tex`원점과 점 $(-5,\,12)$ 사이의 거리를 구하시오.`,
        answerMd: tex`$13$`,
        solutionMd: tex`$\sqrt{(-5)^2+12^2}=\sqrt{169}=13$`,
      },
      {
        difficulty: "high",
        bodyMd: tex`두 점 $P(a,\,1)$, $Q(2,\,-3)$ 사이의 거리가 $5$일 때, 양수 $a$의 값을 구하시오.`,
        answerMd: tex`$a=5$`,
        solutionMd: tex`$(a-2)^2+(1+3)^2=25$에서 $(a-2)^2=9$이므로 $a=5$ 또는 $a=-1$이다. $a$가 양수이므로 $a=5$이다.`,
      },
      {
        difficulty: "high",
        bodyMd: tex`$x$축 위의 점 $P$에서 두 점 $A(1,\,2)$, $B(5,\,4)$까지의 거리가 같을 때, $P$의 $x$좌표를 구하시오.`,
        answerMd: tex`$\frac{9}{2}$`,
        solutionMd: tex`$P(x,\,0)$이라 하면 $\overline{PA}^2=\overline{PB}^2$이므로

$$(x-1)^2+4=(x-5)^2+16$$

정리하면 $8x=36$, 즉 $x=\frac{9}{2}$이다.`,
      },
    ],
  },
];

/** 교사 2: 라이브러리 복사 시연용 소단원 */
const OTHER_UNITS: UnitSeed[] = [
  {
    chapter: "Ⅳ. 집합과 명제",
    section: "1. 집합",
    title: "집합의 연산 (복사 시연용)",
    solutionVisible: { low: true, mid: false, high: false },
    figure: { fixture: "venn.png", alt: "두 집합 A, B의 벤 다이어그램" },
    problems: [
      {
        difficulty: "low",
        bodyMd: tex`$A=\{1,2,3\}$, $B=\{2,3,4\}$일 때 $A\cap B$를 구하시오.`,
        answerMd: tex`$\{2,3\}$`,
        solutionMd: tex`두 집합에 모두 속하는 원소는 $2$, $3$이다.`,
      },
      {
        difficulty: "mid",
        bodyMd: tex`그림은 두 집합 $A$, $B$의 벤 다이어그램이다. $n(A)=5$, $n(B)=4$, $n(A\cap B)=2$일 때 $n(A\cup B)$를 구하시오.${PARAGRAPH}${FIGURE}`,
        answerMd: tex`$7$`,
        solutionMd: tex`$n(A\cup B)=n(A)+n(B)-n(A\cap B)=5+4-2=7$`,
      },
      {
        difficulty: "high",
        bodyMd: tex`전체집합 $U$에 대하여 $n(U)=10$, $n(A)=6$, $n(B)=5$, $n(A\cup B)=9$일 때 $n(A^c\cap B^c)$를 구하시오.`,
        answerMd: tex`$1$`,
        solutionMd: tex`$A^c\cap B^c=(A\cup B)^c$이므로 $n(A^c\cap B^c)=10-9=1$이다.`,
      },
    ],
  },
];

// ---- 만들기 ----

async function seedMaterials(owner: Owner, links: SeedLinks, seeds: MaterialSeed[]): Promise<{ materials: number; files: number }> {
  let files = 0;
  for (const seed of seeds) {
    const material = await createMaterial(owner.teacherId, owner.courseId, {
      category: seed.category,
      title: seed.title,
      bodyMd: seed.bodyMd,
      pinned: seed.pinned ?? false,
      published: seed.published ?? true,
    });
    for (const file of seed.files) {
      if ("link" in file) {
        await attachLink(owner.teacherId, owner.courseId, material.id, links[file.link], file.title, new Date());
      } else {
        const blob = await seedBlob(owner.teacherId, file.fixture, file.name, file.preview);
        await attachBlob(owner.teacherId, owner.courseId, material.id, blob.id, null);
      }
      files++;
    }
  }
  return { materials: seeds.length, files };
}

async function seedUnits(owner: Owner, seeds: UnitSeed[]): Promise<{ units: number; problems: number }> {
  let problems = 0;
  for (const seed of seeds) {
    const unit = await createUnit(owner.teacherId, owner.courseId, { chapter: seed.chapter, section: seed.section, title: seed.title });
    await updateUnit(owner.teacherId, owner.courseId, unit.id, {
      solutionVisibleLow: seed.solutionVisible.low,
      solutionVisibleMid: seed.solutionVisible.mid,
      solutionVisibleHigh: seed.solutionVisible.high,
    });
    // 소단원마다 그림 파일을 한 번 올려 그 소단원의 문항들이 같은 blob을 참조한다.
    let figure = "";
    if (seed.figure) {
      const blob = await seedBlob(owner.teacherId, seed.figure.fixture, seed.figure.fixture);
      figure = `![${seed.figure.alt}](blob:${blob.id})`;
    }
    for (const problem of seed.problems) {
      const fill = (md: string) => md.replaceAll(FIGURE, figure);
      await createProblem(owner.teacherId, owner.courseId, unit.id, {
        difficulty: problem.difficulty,
        bodyMd: fill(problem.bodyMd),
        answerMd: problem.answerMd,
        solutionMd: fill(problem.solutionMd),
        published: problem.published ?? true,
      });
      problems++;
    }
  }
  return { units: seeds.length, problems };
}

/** 교사 1 강좌(공개 자료·소단원·문항)와 교사 2 강좌(복사 시연용 항목)를 채운다. 빈 강좌를 전제로 한다. */
export async function seedContent(owner: Owner, other: Owner, links: SeedLinks): Promise<SeedContentCounts> {
  const materials = [await seedMaterials(owner, links, OWNER_MATERIALS), await seedMaterials(other, links, OTHER_MATERIALS)];
  const units = [await seedUnits(owner, OWNER_UNITS), await seedUnits(other, OTHER_UNITS)];
  const sum = <T>(rows: T[], pick: (row: T) => number) => rows.reduce((total, row) => total + pick(row), 0);
  return {
    materials: sum(materials, (m) => m.materials),
    files: sum(materials, (m) => m.files),
    units: sum(units, (u) => u.units),
    problems: sum(units, (u) => u.problems),
  };
}
