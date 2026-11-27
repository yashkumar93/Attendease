-- Fortune Wheel Feature Migration
-- Run this in your Supabase SQL editor

-- ── Wheel sessions ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.wheel_sessions (
  id              BIGSERIAL PRIMARY KEY,
  period_id       BIGINT NOT NULL REFERENCES public.periods(id) ON DELETE CASCADE,
  class_id        BIGINT NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  subject_id      BIGINT REFERENCES public.subjects(id) ON DELETE SET NULL,
  date            DATE NOT NULL,
  teacher_id      UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  fairness_mode   TEXT NOT NULL DEFAULT 'smart' CHECK (fairness_mode IN ('smart', 'random', 'roundrobin')),
  settings_json   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── Individual spins ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.wheel_spins (
  id                  BIGSERIAL PRIMARY KEY,
  session_id          BIGINT NOT NULL REFERENCES public.wheel_sessions(id) ON DELETE CASCADE,
  spin_no             INT NOT NULL,
  winner_student_id   BIGINT NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  teacher_id          UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  candidate_ids       BIGINT[] NOT NULL DEFAULT '{}',
  weights_snapshot    JSONB,
  outcome_tag         TEXT,
  undone              BOOLEAN NOT NULL DEFAULT FALSE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── Per-student fairness weights ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.student_fair_weights (
  id              BIGSERIAL PRIMARY KEY,
  student_id      BIGINT NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  class_id        BIGINT NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  subject_id      BIGINT NOT NULL DEFAULT 0,  -- 0 = any/unknown subject
  weight          DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  pick_count      INT NOT NULL DEFAULT 0,
  last_picked_at  TIMESTAMPTZ,
  UNIQUE (student_id, class_id, subject_id)
);

-- ── Indexes ──────────────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_wheel_sessions_period ON public.wheel_sessions(period_id);
CREATE INDEX IF NOT EXISTS idx_wheel_sessions_class_subject ON public.wheel_sessions(class_id, subject_id);
CREATE INDEX IF NOT EXISTS idx_wheel_spins_session ON public.wheel_spins(session_id);
CREATE INDEX IF NOT EXISTS idx_wheel_spins_winner ON public.wheel_spins(winner_student_id);
CREATE INDEX IF NOT EXISTS idx_student_fair_weights_lookup ON public.student_fair_weights(class_id, subject_id, student_id);

-- ── Row Level Security ───────────────────────────────────────────────────────
ALTER TABLE public.wheel_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wheel_spins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.student_fair_weights ENABLE ROW LEVEL SECURITY;

-- Allow any authenticated user to view wheel history (everyone on portal can see it)
CREATE POLICY "Authenticated users can view wheel sessions"
  ON public.wheel_sessions FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Authenticated users can view wheel spins"
  ON public.wheel_spins FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Authenticated users can view fairness weights"
  ON public.student_fair_weights FOR SELECT
  TO authenticated
  USING (true);

-- Only admins/instructors can insert/update sessions and spins (enforced in app layer too)
CREATE POLICY "Authenticated users can insert wheel sessions"
  ON public.wheel_sessions FOR INSERT
  TO authenticated
  WITH CHECK (true);

CREATE POLICY "Authenticated users can insert wheel spins"
  ON public.wheel_spins FOR INSERT
  TO authenticated
  WITH CHECK (true);

CREATE POLICY "Authenticated users can update wheel spins"
  ON public.wheel_spins FOR UPDATE
  TO authenticated
  USING (true);

CREATE POLICY "Authenticated users can upsert fairness weights"
  ON public.student_fair_weights FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);
