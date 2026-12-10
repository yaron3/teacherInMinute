package teacher.minute

import android.util.Log
import com.google.android.gms.tasks.Tasks
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.database.DataSnapshot
import com.google.firebase.database.DatabaseError
import com.google.firebase.database.DatabaseReference
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.database.ServerValue
import com.google.firebase.database.ValueEventListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

object AndroidChatManager {
    private const val TAG = "AndroidChatManager"
    private const val TIMEOUT_SECONDS = 15L

    @JvmStatic
    fun fetchMessagesJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .child("messages")
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )

        val array = JSONArray()
        for (child in snapshot.children) {
            val id = child.key ?: continue
            val text = child.child("text").getValue(String::class.java) ?: continue
            val senderUid = child.child("senderUid").getValue(String::class.java) ?: continue
            val senderRole = child.child("senderRole").getValue(String::class.java) ?: "student"
            val createdAt = child.child("createdAt").value.asDoubleOrNull() ?: 0.0

            array.put(
                JSONObject()
                    .put("id", id)
                    .put("text", text)
                    .put("senderUid", senderUid)
                    .put("senderRole", senderRole)
                    .put("createdAt", createdAt)
            )
        }
        Log.i(TAG, "Fetched board strokes questionId=$questionId count=${array.length()}")
        return array.toString()
    }

    @JvmStatic
    fun sendText(questionId: String, text: String, senderRole: String, kind: String) {
        val uid = FirebaseAuth.getInstance().currentUser?.uid
            ?: throw IllegalStateException("Not signed in")
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("messages")
            .push()

        val payload = mapOf(
            "text" to text,
            "senderUid" to uid,
            "senderRole" to senderRole,
            "createdAt" to System.currentTimeMillis().toDouble(),
            "kind" to kind
        )

        Log.i(TAG, "Sending message questionId=$questionId role=$senderRole kind=$kind")
        Tasks.await(ref.setValue(payload), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    @JvmStatic
    fun appendQuestionText(questionId: String, addition: String): String {
        val trimmedAddition = addition.trim()
        if (trimmedAddition.isEmpty()) return ""

        val questionRef = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
        val snapshot = Tasks.await(questionRef.get(), TIMEOUT_SECONDS, TimeUnit.SECONDS)
        val current = snapshot.firstString("text", "questionText", "originalQuestion", "message", "topic")
        val next = appendingQuestionText(trimmedAddition, current)
        val payload = mapOf(
            "text" to next,
            "questionText" to next
        )

        Log.i(TAG, "Appending formula to question text questionId=$questionId")
        Tasks.await(questionRef.updateChildren(payload), TIMEOUT_SECONDS, TimeUnit.SECONDS)
        return next
    }

    @JvmStatic
    fun fetchBoardStrokesJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .child("board")
                .child("strokes")
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )

        val array = JSONArray()
        for (child in snapshot.children) {
            val id = child.key ?: continue
            val points = JSONArray()
            for (point in child.child("points").children) {
                val x = point.child("x").value.asDoubleOrNull() ?: continue
                val y = point.child("y").value.asDoubleOrNull() ?: continue
                points.put(JSONObject().put("x", x).put("y", y))
            }
            if (points.length() == 0) continue

            array.put(
                JSONObject()
                    .put("id", id)
                    .put("points", points)
                    .put("createdAt", child.child("createdAt").value.asDoubleOrNull() ?: 0.0)
                    .put("senderUid", child.child("senderUid").getValue(String::class.java) ?: "")
            )
        }
        return array.toString()
    }

    @JvmStatic
    fun sendStroke(questionId: String, pointsJson: String) {
        val pointsArray = JSONArray(pointsJson)
        val points = mutableListOf<Map<String, Double>>()
        for (index in 0 until pointsArray.length()) {
            val point = pointsArray.optJSONObject(index) ?: continue
            points.add(
                mapOf(
                    "x" to point.optDouble("x", 0.0),
                    "y" to point.optDouble("y", 0.0)
                )
            )
        }
        if (points.isEmpty()) return

        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("board")
            .child("strokes")
            .push()

        val uid = FirebaseAuth.getInstance().currentUser?.uid
            ?: throw IllegalStateException("Not signed in")
        val payload = mapOf(
            "points" to points,
            "createdAt" to System.currentTimeMillis().toDouble(),
            "senderUid" to uid
        )

        Log.i(TAG, "Sending board stroke questionId=$questionId points=${points.size}")
        Tasks.await(ref.setValue(payload), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    /** Removes the given strokes in one update, so the peer sees them go together. */
    @JvmStatic
    fun eraseStrokes(questionId: String, idsJson: String) {
        val ids = JSONArray(idsJson)
        val removals = HashMap<String, Any?>()
        for (index in 0 until ids.length()) {
            val id = ids.optString(index)
            if (id.isNotEmpty()) removals[id] = null
        }
        if (removals.isEmpty()) return
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("board")
            .child("strokes")
        Log.i(TAG, "Erasing board strokes questionId=$questionId count=${removals.size}")
        Tasks.await(ref.updateChildren(removals), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    @JvmStatic
    fun clearBoard(questionId: String) {
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("board")
            .child("strokes")
        Tasks.await(ref.removeValue(), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    @JvmStatic
    fun fetchBoardViewportsJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .child("board")
                .child("viewports")
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )

        val rows = JSONObject()
        for (child in snapshot.children) {
            val key = child.key ?: continue
            val width = child.child("width").value.asDoubleOrNull() ?: continue
            val height = child.child("height").value.asDoubleOrNull() ?: continue
            if (width <= 0.0 || height <= 0.0) continue
            rows.put(
                key,
                JSONObject()
                    .put("x", child.child("x").value.asDoubleOrNull() ?: 0.0)
                    .put("y", child.child("y").value.asDoubleOrNull() ?: 0.0)
                    .put("width", width)
                    .put("height", height)
                    .put("updatedAt", child.child("updatedAt").value.asDoubleOrNull() ?: 0.0)
            )
        }
        return rows.toString()
    }

    @JvmStatic
    fun updateBoardViewport(
        questionId: String,
        role: String,
        x: Double,
        y: Double,
        width: Double,
        height: Double
    ) {
        if (width <= 0.0 || height <= 0.0) return
        val key = role.trim().lowercase().ifBlank { "participant" }
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("board")
            .child("viewports")
            .child(key)
        val payload = mapOf(
            "x" to x,
            "y" to y,
            "width" to width,
            "height" to height,
            "updatedAt" to System.currentTimeMillis().toDouble()
        )
        Tasks.await(ref.setValue(payload), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    @JvmStatic
    fun setChatPaused(questionId: String, role: String, paused: Boolean) {
        val key = role.trim().lowercase().ifBlank { "participant" }
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("chatPaused")
            .child(key)
        Tasks.await(ref.setValue(paused), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    @JvmStatic
    fun fetchChatPausedJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .child("chatPaused")
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )

        val rows = JSONObject()
        for (child in snapshot.children) {
            val key = child.key ?: continue
            val value = child.getValue(Boolean::class.java) ?: continue
            rows.put(key, value)
        }
        return rows.toString()
    }

    /**
     * Raised by a participant who is in the lesson without their audio yet —
     * still connecting, or started by chat instead — so the other side knows
     * to type rather than talk. It is also what lets a teacher still waiting on
     * their own audio join a student who has already started by chat.
     */
    @JvmStatic
    fun setMediaPending(questionId: String, role: String, pending: Boolean) {
        val key = role.trim().lowercase().ifBlank { "participant" }
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("mediaPending")
            .child(key)
        Tasks.await(ref.setValue(pending), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    /**
     * Tells the other side whether this participant's microphone and camera
     * are on: bit 1 is a muted microphone, bit 2 a camera that is off.
     */
    @JvmStatic
    fun setMediaState(questionId: String, role: String, state: Int) {
        val key = role.trim().lowercase().ifBlank { "participant" }
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("mediaState")
            .child(key)
        Tasks.await(ref.setValue(state), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    @JvmStatic
    fun fetchMediaStateJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .child("mediaState")
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )

        val rows = JSONObject()
        for (child in snapshot.children) {
            val key = child.key ?: continue
            val value = child.getValue(Long::class.java) ?: continue
            rows.put(key, value)
        }
        return rows.toString()
    }

    /**
     * Switches the lesson's medium — text, audio or video — for both
     * participants. The other side follows it from the session details.
     */
    @JvmStatic
    fun setConversationType(questionId: String, conversationType: String) {
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("conversationType")
        Tasks.await(ref.setValue(conversationType), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    /**
     * The student's leave to draw on the board: the student writes
     * `requested`, the teacher answers `granted` or `declined` under the same
     * request id. See `BoardDrawPermission` on the Swift side.
     */
    @JvmStatic
    fun setBoardPermission(questionId: String, status: String, requestId: String) {
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("boardPermission")
        val payload = mapOf(
            "status" to status,
            "requestId" to requestId,
            "updatedAt" to ServerValue.TIMESTAMP
        )
        Tasks.await(ref.setValue(payload), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    @JvmStatic
    fun fetchBoardPermissionJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .child("boardPermission")
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )

        val row = JSONObject()
        snapshot.child("status").getValue(String::class.java)?.let { row.put("status", it) }
        snapshot.child("requestId").getValue(String::class.java)?.let { row.put("requestId", it) }
        return row.toString()
    }

    /**
     * The teacher's ask to turn on audio or video, and the student's answer:
     * the teacher writes `requested` (or `cancelled`), the student answers
     * `approvedFull`, `approvedTeacherOnly` or `declined` under the same
     * request id. See `LessonMediaRequest` on the Swift side.
     */
    @JvmStatic
    fun setMediaRequest(questionId: String, status: String, requestId: String, conversationType: String) {
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("mediaRequest")
        val payload = mapOf(
            "status" to status,
            "requestId" to requestId,
            "conversationType" to conversationType,
            "updatedAt" to ServerValue.TIMESTAMP
        )
        Tasks.await(ref.setValue(payload), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    @JvmStatic
    fun fetchMediaRequestJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .child("mediaRequest")
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )

        val row = JSONObject()
        snapshot.child("status").getValue(String::class.java)?.let { row.put("status", it) }
        snapshot.child("requestId").getValue(String::class.java)?.let { row.put("requestId", it) }
        snapshot.child("conversationType").getValue(String::class.java)?.let { row.put("conversationType", it) }
        return row.toString()
    }

    @JvmStatic
    fun fetchMediaPendingJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .child("mediaPending")
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )

        val rows = JSONObject()
        for (child in snapshot.children) {
            val key = child.key ?: continue
            val value = child.getValue(Boolean::class.java) ?: continue
            rows.put(key, value)
        }
        return rows.toString()
    }

    /**
     * What this participant tells the other side while the lesson connects:
     * a permission it is waiting on ("microphone", "camera"), or that it left
     * ("cancelled"). A blank signal removes the entry.
     */
    @JvmStatic
    fun setConnectionSetupSignal(questionId: String, role: String, signal: String) {
        val key = role.trim().lowercase().ifBlank { "participant" }
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
            .child("connectionSetup")
            .child(key)
        val write = if (signal.isBlank()) ref.removeValue() else ref.setValue(signal)
        Tasks.await(write, TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    /**
     * Both sides' `connectionSetup` entries and the question's live status, as
     * `{"status": "in_progress", "signals": {"student": "microphone"}}`. A
     * removed question reads with an empty status.
     *
     * The entries are read first: a participant who leaves writes theirs just
     * before the question is removed, and read the other way round that write
     * could be missed between the two reads.
     */
    @JvmStatic
    fun fetchConnectionSetupJson(questionId: String): String {
        val question = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
        val entries = Tasks.await(
            question.child("connectionSetup").get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )
        val status = Tasks.await(
            question.child("status").get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        ).value as? String ?: ""

        val signals = JSONObject()
        for (child in entries.children) {
            val key = child.key ?: continue
            val value = child.value as? String ?: continue
            signals.put(key, value)
        }
        return JSONObject()
            .put("status", status)
            .put("signals", signals)
            .toString()
    }

    @JvmStatic
    fun markQuestionAccepted(questionId: String, teacherId: String) {
        val values = mutableMapOf<String, Any>(
            "status" to "accepted",
            "acceptedAt" to System.currentTimeMillis().toDouble()
        )
        if (teacherId.isNotBlank()) {
            values["teacherId"] = teacherId
        }

        Log.i(TAG, "Marking question accepted questionId=$questionId teacherId=$teacherId")
        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)
        Tasks.await(ref.updateChildren(values), TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    // A student waiting for a teacher used to learn the answer by calling
    // getQuestionStatus once a second — a Cloud Function round trip per tick,
    // and up to a second of delay after the teacher actually accepted. This
    // listener keeps the question's live status in memory so the Swift side can
    // read it locally and react as soon as RTDB pushes the change.
    @Volatile private var cachedQuestionStatusJson: String? = null
    @Volatile private var questionStatusRemoved: Boolean = false
    @Volatile private var questionStatusError: String? = null
    private var questionStatusListener: ValueEventListener? = null
    private var questionStatusRef: DatabaseReference? = null
    private var questionStatusId: String? = null

    @JvmStatic
    @Synchronized
    fun startQuestionStatusListener(questionId: String) {
        if (questionStatusId == questionId && questionStatusListener != null) return
        stopQuestionStatusListener()

        val ref = FirebaseDatabase.getInstance()
            .getReference("questions")
            .child(questionId)

        val listener = object : ValueEventListener {
            override fun onDataChange(snapshot: DataSnapshot) {
                val status = snapshot.child("status").getValue(String::class.java)
                if (status.isNullOrBlank()) {
                    // The backend deletes this node when a question is cancelled
                    // or archived, so its disappearance is itself the answer.
                    questionStatusRemoved = !snapshot.exists()
                    cachedQuestionStatusJson = JSONObject().toString()
                    return
                }
                questionStatusRemoved = false
                cachedQuestionStatusJson = JSONObject()
                    .put("status", status)
                    .put("liveKitRoom", snapshot.child("liveKitRoom").getValue(String::class.java) ?: "")
                    .put("liveKitToken", snapshot.child("liveKitToken").getValue(String::class.java) ?: "")
                    .put("questionId", snapshot.firstString("questionId", "questionID", "id"))
                    .toString()
                questionStatusError = null
            }

            override fun onCancelled(error: DatabaseError) {
                Log.e(TAG, "Question status listener cancelled qid=$questionId", error.toException())
                questionStatusError = error.message
            }
        }

        ref.addValueEventListener(listener)
        questionStatusListener = listener
        questionStatusRef = ref
        questionStatusId = questionId
        Log.i(TAG, "Question status listener attached qid=$questionId")
    }

    @JvmStatic
    @Synchronized
    fun stopQuestionStatusListener() {
        val listener = questionStatusListener
        val ref = questionStatusRef
        if (listener != null && ref != null) {
            ref.removeEventListener(listener)
            Log.i(TAG, "Question status listener detached qid=$questionStatusId")
        }
        questionStatusListener = null
        questionStatusRef = null
        questionStatusId = null
        cachedQuestionStatusJson = null
        questionStatusRemoved = false
        questionStatusError = null
    }

    /**
     * The listener's latest view, as `{"state": ..., "question": {...}}`.
     *
     * `state` is "ready" once a snapshot has arrived, "gone" when the question
     * node has been removed, "error" if the listener was cancelled, and
     * "pending" before the first delivery.
     */
    @JvmStatic
    fun liveQuestionStatusJson(): String {
        val cached = cachedQuestionStatusJson
        val state = when {
            questionStatusError != null -> "error"
            cached == null -> "pending"
            questionStatusRemoved -> "gone"
            else -> "ready"
        }
        return JSONObject()
            .put("state", state)
            .put("question", JSONObject(cached ?: "{}"))
            .toString()
    }

    @JvmStatic
    fun fetchQuestionStatusJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )

        val status = snapshot.child("status").getValue(String::class.java)
        if (status.isNullOrBlank()) {
            return JSONObject().toString()
        }

        return JSONObject()
            .put("status", status)
            .put("liveKitRoom", snapshot.child("liveKitRoom").getValue(String::class.java) ?: "")
            .put("liveKitToken", snapshot.child("liveKitToken").getValue(String::class.java) ?: "")
            .put("questionId", snapshot.firstString("questionId", "questionID", "id"))
            .toString()
    }

    @JvmStatic
    fun fetchSessionDetailsJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("questions")
                .child(questionId)
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )
        if (!snapshot.exists()) return JSONObject().toString()

        return JSONObject()
            .put("questionId", snapshot.firstString("questionId", "questionID", "id"))
            .put("studentId", snapshot.firstString("studentId", "studentUID", "studentId"))
            .put("teacherId", snapshot.firstString("teacherId", "teacherUID", "teacherId"))
            .put("studentName", snapshot.firstString("studentName", "studentFullName", "studentDisplayName", "name"))
            .put("teacherName", snapshot.firstString("teacherName", "teacherFullName", "teacherDisplayName"))
            // Each side's shared picture, snapshotted by acceptInvite. The lesson
            // can only get the other side's picture from here — Firestore rules
            // keep users from reading each other's profiles — and without these
            // two keys Android showed the blank avatar for the other side (IT-31).
            .put("studentImageURL", snapshot.firstString("studentImageURL", "studentProfileImageURL", "studentPhotoURL"))
            .put("teacherImageURL", snapshot.firstString("teacherImageURL", "teacherProfileImageURL", "teacherPhotoURL"))
            .put("text", snapshot.firstString("text", "questionText", "originalQuestion", "message", "topic"))
            .put("createdAt", snapshot.child("createdAt").value.asDoubleOrNull() ?: 0.0)
            .put(
                "acceptedAt",
                snapshot.child("acceptedAt").value.asDoubleOrNull()
                    ?: snapshot.child("connectedAt").value.asDoubleOrNull()
                    ?: snapshot.child("startedAt").value.asDoubleOrNull()
                    ?: 0.0
            )
            // When both sides had finished connecting: the session is counted
            // from here, and absent until then.
            .put("startedAt", snapshot.child("startedAt").value.asDoubleOrNull() ?: 0.0)
            .put(
                "pricePerMinuteCents",
                snapshot.child("pricePerMinuteCents").value.asIntOrNull()
                    ?: snapshot.child("ratePerMinuteCents").value.asIntOrNull()
                    ?: snapshot.child("costPerMinuteCents").value.asIntOrNull()
                    ?: 0
            )
            .put(
                "teacherSharePercent",
                snapshot.child("teacherSharePercent").value.asDoubleOrNull()
                    ?: snapshot.child("teacherShare").value.asDoubleOrNull()
                    ?: 75.0
            )
            .put("conversationType", snapshot.firstString("conversationType"))
            .put("isDemo", snapshot.child("isDemo").value == true)
            // A live question always has its status, and ChatSessionService
            // reads a node without one as a stub left after the lesson ended.
            // Leaving it out made every live lesson read as ended the moment
            // the Android side connected. Null leaves the key out, so a stub
            // still reads as ended.
            .put("status", snapshot.child("status").value?.toString())
            .toString()
    }

    // ── Lesson presence ─────────────────────────────────────────────────────
    //
    // Once the lesson has started, each side keeps its entry under
    // `lessonPresence/{qid}/{role}` — see LessonPresence.swift. The lesson ends,
    // and is billed, as of the first side to leave or to lose its connection
    // and not come back.

    private var presenceListener: ValueEventListener? = null
    private var presenceConnectedRef: DatabaseReference? = null

    /**
     * This device's own database connection, as `.info/connected` last said
     * while presence is kept. False until it first reports, and again once
     * presence stops. Read by the lesson to tell this side it is offline (IT-36).
     */
    @Volatile
    private var databaseConnected = false

    @JvmStatic
    fun isDatabaseConnected(): Boolean = databaseConnected

    /**
     * Keeps this side's presence while the lesson runs. On every connection —
     * the first, and each reconnect — adds an entry the server removes when
     * that connection drops, and asks the server to stamp `lostAt` then.
     */
    @JvmStatic
    @Synchronized
    fun startLessonPresence(questionId: String, role: String) {
        detachPresenceListener()
        val side = lessonPresenceSide(questionId, role)
        val connectedRef = FirebaseDatabase.getInstance().getReference(".info/connected")
        val listener = object : ValueEventListener {
            override fun onDataChange(snapshot: DataSnapshot) {
                val connected = snapshot.getValue(Boolean::class.java) == true
                databaseConnected = connected
                if (!connected) {
                    Log.i(TAG, "Lesson presence disconnected questionId=$questionId role=$role")
                    return
                }
                // A new entry for each connection: the handler of one that
                // dropped removes its own entry only, however late the server
                // gets to it.
                val entry = side.child("connections").push()
                entry.onDisconnect().removeValue()
                side.child("lostAt").onDisconnect().setValue(ServerValue.TIMESTAMP)
                entry.setValue(true)
                Log.i(TAG, "Lesson presence connected questionId=$questionId role=$role")
            }

            override fun onCancelled(error: DatabaseError) {
                Log.e(TAG, "Lesson presence listener cancelled questionId=$questionId", error.toException())
            }
        }
        connectedRef.addValueEventListener(listener)
        presenceListener = listener
        presenceConnectedRef = connectedRef
    }

    /**
     * Stops keeping this side's presence, as its session ends. The disconnect
     * handlers are cancelled, here and beneath, so a connection dropping
     * afterwards writes nothing. The entry itself stays: the backend removes the
     * lesson's presence as it settles the lesson.
     */
    @JvmStatic
    @Synchronized
    fun stopLessonPresence(questionId: String, role: String) {
        detachPresenceListener()
        lessonPresenceSide(questionId, role).onDisconnect().cancel()
    }

    /**
     * Stops adding connection entries, and leaves the disconnect handlers
     * alone: for a side that gave up while offline. The server still has to
     * stamp `lostAt` for the connection that dropped, and a new entry written
     * on reconnect would read as this side coming back and keep the lesson
     * going (IT-36).
     */
    @JvmStatic
    @Synchronized
    fun detachLessonPresence() {
        detachPresenceListener()
    }

    /** Stamps this side leaving the lesson, on the server's clock. */
    @JvmStatic
    fun markLeftLesson(questionId: String, role: String) {
        val write = lessonPresenceSide(questionId, role)
            .child("leftAt")
            .setValue(ServerValue.TIMESTAMP)
        Tasks.await(write, TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    /**
     * Restamps this side's `beatAt`, on the server's clock. The other side
     * takes a beat that stops moving as this side gone. See
     * `PeerPresenceTracker` on the Swift side.
     */
    @JvmStatic
    fun beatLessonPresence(questionId: String, role: String) {
        val write = lessonPresenceSide(questionId, role)
            .child("beatAt")
            .setValue(ServerValue.TIMESTAMP)
        Tasks.await(write, TIMEOUT_SECONDS, TimeUnit.SECONDS)
    }

    /** Both sides' presence as the node holds it, keyed by role. */
    @JvmStatic
    fun fetchLessonPresenceJson(questionId: String): String {
        val snapshot = Tasks.await(
            FirebaseDatabase.getInstance()
                .getReference("lessonPresence")
                .child(questionId)
                .get(),
            TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        )
        val value = snapshot.value as? Map<*, *> ?: return JSONObject().toString()
        return JSONObject(value).toString()
    }

    private fun lessonPresenceSide(questionId: String, role: String): DatabaseReference {
        val key = role.trim().lowercase().ifBlank { "participant" }
        return FirebaseDatabase.getInstance()
            .getReference("lessonPresence")
            .child(questionId)
            .child(key)
    }

    private fun detachPresenceListener() {
        val listener = presenceListener
        val ref = presenceConnectedRef
        if (listener != null && ref != null) {
            ref.removeEventListener(listener)
        }
        presenceListener = null
        presenceConnectedRef = null
        databaseConnected = false
    }

    private fun appendingQuestionText(addition: String, current: String): String {
        val trimmedCurrent = current.trim()
        val trimmedAddition = addition.trim()
        if (trimmedAddition.isEmpty()) return trimmedCurrent
        if (trimmedCurrent.isEmpty()) return trimmedAddition
        if (trimmedCurrent.contains(trimmedAddition)) return trimmedCurrent
        return "$trimmedCurrent\n$trimmedAddition"
    }

    private fun Any?.asDoubleOrNull(): Double? {
        return when (this) {
            is Number -> toDouble()
            is String -> toDoubleOrNull()
            else -> null
        }
    }

    private fun Any?.asIntOrNull(): Int? {
        return when (this) {
            is Number -> toInt()
            is String -> toIntOrNull()
            else -> null
        }
    }

    private fun com.google.firebase.database.DataSnapshot.firstString(vararg keys: String): String {
        for (key in keys) {
            val value = child(key).getValue(String::class.java)
            if (!value.isNullOrBlank()) return value
        }
        return ""
    }
}
