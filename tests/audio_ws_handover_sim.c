/*
 * Host simulation of the audio WebSocket hand-over in the ESP32 firmware.
 *
 * The functions under test are not copied here: tests/test_audio_ws_handover.py
 * cuts them out of components/web_api/control_api.c and
 * components/ft710_audio/ft710_audio.c and this file includes that text
 * ("audio_ws_under_test.inc").  Everything they call is replaced by a small
 * model of FreeRTOS (tasks, critical sections, mutexes, stream buffers) and of
 * the parts of esp_http_server that matter for a connection that closes while
 * another one opens: one server task, the work queue it drains one item per
 * loop, the session table, descriptors that are handed out lowest-first, and
 * the deferred close a WebSocket CLOSE frame leaves behind.
 *
 * Tasks are threads, but only one runs at a time and time is virtual, so a run
 * is a pure function of its seed: every blocking call hands control to a
 * scheduler that picks the next runnable task at random and, when none is
 * runnable, jumps the clock to the next timeout.  Each trial runs in its own
 * process (the firmware code keeps its state in statics) and reports its
 * outcome as the exit status.
 *
 * The FreeRTOS rule this is about: a stream buffer may have one blocked reader.
 * A second one fails configASSERT() in xStreamBufferReceive() and the ESP32
 * reboots.  Here that is the outcome "crash".
 */
#define _POSIX_C_SOURCE 200809L

#include <inttypes.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

/* ------------------------------------------------------------------------ */
/* Outcomes                                                                  */
/* ------------------------------------------------------------------------ */

enum {
    OUT_OK = 0,
    OUT_CRASH = 20,       /* two tasks blocked reading the PCM stream buffer */
    OUT_SPIN,             /* a task loops without ever waiting */
    OUT_GARBAGE,          /* PCM written into a connection that is not an open audio WebSocket */
    OUT_KILLED,           /* the server dropped the new connection */
    OUT_NO_READY,         /* the new connection never got its "ready" message */
    OUT_NO_AUDIO,         /* the new connection got no audio, or the audio stopped */
    OUT_STATE,            /* wrong owner, PCM stream closed, or not exactly one sender task */
    OUT_FOREIGN,          /* the new connection got frames from the previous session's sender */
    OUT_DEADLOCK,         /* nothing can run any more */
    OUT_SETUP,            /* the scenario could not be set up (model error) */
    OUT_COUNT_END
};

static const char *outcome_name(int code)
{
    switch (code) {
        case OUT_OK: return "ok";
        case OUT_CRASH: return "crash";
        case OUT_SPIN: return "spin";
        case OUT_GARBAGE: return "garbage";
        case OUT_KILLED: return "killed";
        case OUT_NO_READY: return "no-ready";
        case OUT_NO_AUDIO: return "no-audio";
        case OUT_STATE: return "state";
        case OUT_FOREIGN: return "foreign";
        case OUT_DEADLOCK: return "deadlock";
        case OUT_SETUP: return "setup";
        default: return "error";
    }
}

/* ------------------------------------------------------------------------ */
/* Deterministic cooperative scheduler                                       */
/* ------------------------------------------------------------------------ */

#define SIM_MAX_TASKS 96
#define SIM_FOREVER UINT64_MAX
#define SIM_SPIN_LIMIT 400000U

enum { T_UNUSED = 0, T_READY, T_RUNNING, T_BLOCKED, T_DONE };

typedef struct sim_task {
    int id;
    int state;
    const char *name;
    uint64_t wake_us;
    bool timed_out;
    const void *wait_obj;
    pthread_cond_t cond;
    void (*entry)(void *);
    void *arg;
    bool is_sender;
} sim_task_t;

static struct {
    pthread_mutex_t lock;
    sim_task_t tasks[SIM_MAX_TASKS];
    int count;
    sim_task_t *current;
    uint64_t now_us;
    uint64_t rng;
    unsigned steps_without_time;
    unsigned yield_permille;
    int in_critical;
    bool verbose;
} sim = { .lock = PTHREAD_MUTEX_INITIALIZER };

static void sim_finish(int outcome) __attribute__((noreturn));
static void sim_finish(int outcome)
{
    if (sim.verbose) fprintf(stderr, "[%9.3f ms] outcome: %s\n", (double)sim.now_us / 1000.0, outcome_name(outcome));
    fflush(NULL);
    _exit(outcome);
}

static void sim_trace(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void sim_trace(const char *fmt, ...)
{
    if (!sim.verbose) return;
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "[%9.3f ms] %-12s ", (double)sim.now_us / 1000.0, sim.current ? sim.current->name : "-");
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    va_end(ap);
}

static uint64_t sim_random(void)
{
    uint64_t x = sim.rng;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    sim.rng = x;
    return x * 0x2545F4914F6CDD1DULL;
}

static uint64_t sim_range(uint64_t low, uint64_t high)
{
    return high <= low ? low : low + sim_random() % (high - low + 1);
}

/* Hands the CPU to the next task.  Called by the task that is leaving it. */
static void sim_dispatch(void)
{
    for (;;) {
        int ready[SIM_MAX_TASKS];
        int n = 0;
        for (int i = 0; i < sim.count; ++i) {
            if (sim.tasks[i].state == T_READY) ready[n++] = i;
        }
        if (n == 0) {
            uint64_t next = SIM_FOREVER;
            for (int i = 0; i < sim.count; ++i) {
                if (sim.tasks[i].state == T_BLOCKED && sim.tasks[i].wake_us < next) next = sim.tasks[i].wake_us;
            }
            if (next == SIM_FOREVER) sim_finish(OUT_DEADLOCK);
            if (next > sim.now_us) {
                sim.now_us = next;
                sim.steps_without_time = 0;
            }
            for (int i = 0; i < sim.count; ++i) {
                sim_task_t *t = &sim.tasks[i];
                if (t->state == T_BLOCKED && t->wake_us <= sim.now_us) {
                    t->state = T_READY;
                    t->timed_out = true;
                }
            }
            continue;
        }
        sim_task_t *next_task = &sim.tasks[ready[sim_random() % (uint64_t)n]];
        next_task->state = T_RUNNING;
        sim.current = next_task;
        pthread_cond_signal(&next_task->cond);
        return;
    }
}

static void sim_wait_for_cpu(sim_task_t *self)
{
    while (self->state != T_RUNNING) pthread_cond_wait(&self->cond, &sim.lock);
}

static void sim_check_not_critical(const char *what)
{
    if (sim.in_critical != 0) {
        fprintf(stderr, "model error: %s inside a critical section\n", what);
        sim_finish(OUT_SETUP);
    }
}

/* Blocks the running task until sim_wake(obj) or the timeout. True = woken. */
static bool sim_wait(const void *obj, uint64_t timeout_us)
{
    sim_task_t *self = sim.current;
    sim_check_not_critical("blocking call");
    self->state = T_BLOCKED;
    self->wait_obj = obj;
    self->timed_out = false;
    self->wake_us = timeout_us == SIM_FOREVER ? SIM_FOREVER : sim.now_us + timeout_us;
    sim_dispatch();
    sim_wait_for_cpu(self);
    self->wait_obj = NULL;
    return !self->timed_out;
}

static void sim_sleep(uint64_t us)
{
    (void)sim_wait(NULL, us);
}

static void sim_wake(const void *obj)
{
    for (int i = 0; i < sim.count; ++i) {
        sim_task_t *t = &sim.tasks[i];
        if (t->state == T_BLOCKED && t->wait_obj == obj && obj != NULL) {
            t->state = T_READY;
            t->timed_out = false;
        }
    }
}

static void sim_yield(void)
{
    sim_task_t *self = sim.current;
    sim_check_not_critical("yield");
    self->state = T_READY;
    sim_dispatch();
    sim_wait_for_cpu(self);
}

/* Every modelled call passes here: a possible preemption point, and the place
 * where a task that never waits is caught. */
static void sim_step(void)
{
    if (++sim.steps_without_time > SIM_SPIN_LIMIT) sim_finish(OUT_SPIN);
    if (sim.in_critical == 0 && sim.yield_permille != 0 && sim_random() % 1000U < sim.yield_permille) sim_yield();
}

static void sim_task_exit(void) __attribute__((noreturn));
static void sim_task_exit(void)
{
    sim_task_t *self = sim.current;
    sim_check_not_critical("task exit");
    self->state = T_DONE;
    sim_dispatch();
    pthread_mutex_unlock(&sim.lock);
    pthread_exit(NULL);
}

static void *sim_trampoline(void *arg)
{
    sim_task_t *self = (sim_task_t *)arg;
    pthread_mutex_lock(&sim.lock);
    sim_wait_for_cpu(self);
    self->entry(self->arg);
    sim_task_exit();
}

static sim_task_t *sim_spawn(const char *name, void (*entry)(void *), void *arg)
{
    if (sim.count >= SIM_MAX_TASKS) {
        fprintf(stderr, "model error: too many tasks\n");
        sim_finish(OUT_SETUP);
    }
    sim_task_t *t = &sim.tasks[sim.count];
    memset(t, 0, sizeof(*t));
    t->id = sim.count++;
    t->state = T_READY;
    t->name = name;
    t->entry = entry;
    t->arg = arg;
    pthread_cond_init(&t->cond, NULL);
    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attr, 512 * 1024);
    if (pthread_create(&thread, &attr, sim_trampoline, t) != 0) {
        fprintf(stderr, "model error: pthread_create failed\n");
        sim_finish(OUT_SETUP);
    }
    pthread_attr_destroy(&attr);
    return t;
}

/* ------------------------------------------------------------------------ */
/* FreeRTOS and ESP-IDF names used by the firmware code                      */
/* ------------------------------------------------------------------------ */

typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM 0x101
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_INVALID_STATE 0x103
#define ESP_ERR_INVALID_SIZE 0x104
#define ESP_ERR_NOT_FOUND 0x105
#define ESP_ERR_TIMEOUT 0x107

static const char *TAG = "control_api";

static void sim_log(const char *tag, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void sim_log(const char *tag, const char *fmt, ...)
{
    if (!sim.verbose) return;
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "[%9.3f ms] %-12s %s: ", (double)sim.now_us / 1000.0, sim.current ? sim.current->name : "-", tag);
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    va_end(ap);
}
#define ESP_LOGI(tag, ...) sim_log(tag, __VA_ARGS__)
#define ESP_LOGW(tag, ...) sim_log(tag, __VA_ARGS__)
#define ESP_LOGE(tag, ...) sim_log(tag, __VA_ARGS__)

typedef int BaseType_t;
typedef uint32_t TickType_t;
#define pdTRUE 1
#define pdFALSE 0
#define pdPASS 1
#define pdFAIL 0
#define portMAX_DELAY 0xFFFFFFFFU
#define pdMS_TO_TICKS(ms) ((TickType_t)(ms))   /* CONFIG_FREERTOS_HZ=1000 */

static uint64_t ticks_to_us(TickType_t ticks)
{
    return ticks == portMAX_DELAY ? SIM_FOREVER : (uint64_t)ticks * 1000U;
}

/* Critical sections: no other task may run inside one. */
typedef struct { int unused; } portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED { 0 }
static void port_enter_critical(portMUX_TYPE *mux) { (void)mux; sim_step(); sim.in_critical++; }
static void port_exit_critical(portMUX_TYPE *mux) { (void)mux; sim.in_critical--; }
#define portENTER_CRITICAL(mux) port_enter_critical(mux)
#define portEXIT_CRITICAL(mux) port_exit_critical(mux)

/* Mutex semaphores: given back by the task that took them. */
typedef struct sim_mutex { sim_task_t *owner; } *SemaphoreHandle_t;

static SemaphoreHandle_t xSemaphoreCreateMutex(void)
{
    return calloc(1, sizeof(struct sim_mutex));
}

static BaseType_t xSemaphoreTake(SemaphoreHandle_t mutex, TickType_t ticks)
{
    sim_step();
    const uint64_t deadline = ticks == portMAX_DELAY ? SIM_FOREVER : sim.now_us + ticks_to_us(ticks);
    while (mutex->owner != NULL) {
        if (deadline != SIM_FOREVER && sim.now_us >= deadline) return pdFALSE;
        (void)sim_wait(mutex, deadline == SIM_FOREVER ? SIM_FOREVER : deadline - sim.now_us);
    }
    mutex->owner = sim.current;
    return pdTRUE;
}

static BaseType_t xSemaphoreGive(SemaphoreHandle_t mutex)
{
    sim_step();
    if (mutex->owner != sim.current) {
        /* FreeRTOS asserts in xTaskPriorityDisinherit(). */
        fprintf(stderr, "firmware error: mutex given by a task that does not hold it\n");
        sim_finish(OUT_CRASH);
    }
    mutex->owner = NULL;
    sim_wake(mutex);
    return pdTRUE;
}

/* Tasks. */
typedef void (*TaskFunction_t)(void *);
static int g_last_sender_task = -1;
static BaseType_t xTaskCreate(TaskFunction_t fn, const char *name, uint32_t stack, void *arg, int priority, void *handle)
{
    (void)stack; (void)priority; (void)handle;
    sim_task_t *t = sim_spawn(name, fn, arg);
    t->is_sender = strcmp(name, "audio_ws_tx") == 0;
    if (t->is_sender) g_last_sender_task = t->id;
    return pdPASS;
}

static void vTaskDelay(TickType_t ticks)
{
    sim_step();
    sim_sleep(ticks_to_us(ticks));
}

static void vTaskDelete(void *task) __attribute__((noreturn));
static void vTaskDelete(void *task)
{
    (void)task;
    sim_task_exit();
}

/* Stream buffer: one blocked reader at most, like FreeRTOS. */
typedef struct sim_stream {
    uint8_t *data;
    size_t capacity;
    size_t used;
    sim_task_t *waiting_reader;
} *StreamBufferHandle_t;

static StreamBufferHandle_t xStreamBufferCreate(size_t capacity, size_t trigger)
{
    (void)trigger;
    StreamBufferHandle_t sb = calloc(1, sizeof(*sb));
    sb->data = malloc(capacity);
    sb->capacity = capacity;
    return sb;
}

static BaseType_t xStreamBufferReset(StreamBufferHandle_t sb)
{
    sim_step();
    if (sb->waiting_reader != NULL) return pdFAIL;   /* cannot reset while a task is blocked on it */
    sb->used = 0;
    return pdPASS;
}

static size_t xStreamBufferBytesAvailable(StreamBufferHandle_t sb)
{
    return sb->used;
}

static size_t xStreamBufferSend(StreamBufferHandle_t sb, const void *data, size_t len, TickType_t ticks)
{
    (void)ticks;
    sim_step();
    const size_t space = sb->capacity - sb->used;
    const size_t n = len < space ? len : space;
    memcpy(sb->data + sb->used, data, n);
    sb->used += n;
    if (sb->used != 0 && sb->waiting_reader != NULL) sim_wake(sb);
    return n;
}

static size_t xStreamBufferReceive(StreamBufferHandle_t sb, void *out, size_t capacity, TickType_t ticks)
{
    sim_step();
    if (ticks != 0 && sb->used == 0) {
        if (sb->waiting_reader != NULL) {
            /* configASSERT( pxStreamBuffer->xTaskWaitingToReceive == NULL ) */
            sim_trace("ASSERT: stream buffer already has a blocked reader (%s)", sb->waiting_reader->name);
            sim_finish(OUT_CRASH);
        }
        sb->waiting_reader = sim.current;
        (void)sim_wait(sb, ticks_to_us(ticks));
        sb->waiting_reader = NULL;
    }
    const size_t n = sb->used < capacity ? sb->used : capacity;
    memcpy(out, sb->data, n);
    memmove(sb->data, sb->data + n, sb->used - n);
    sb->used -= n;
    return n;
}

/* ------------------------------------------------------------------------ */
/* esp_http_server model                                                     */
/* ------------------------------------------------------------------------ */

#define HTTPD_MAX_SESSIONS 14
#define LWIP_MAX_SOCKETS 24
#define LWIP_SOCKET_OFFSET 40
#define MAX_CONNS 64
#define CTRL_QUEUE 512

typedef void *httpd_handle_t;
typedef void (*httpd_work_fn_t)(void *arg);

typedef enum {
    HTTPD_WS_TYPE_CONTINUE = 0x0,
    HTTPD_WS_TYPE_TEXT = 0x1,
    HTTPD_WS_TYPE_BINARY = 0x2,
    HTTPD_WS_TYPE_CLOSE = 0x8,
    HTTPD_WS_TYPE_PING = 0x9,
    HTTPD_WS_TYPE_PONG = 0xA,
} httpd_ws_type_t;

typedef struct {
    bool final;
    bool fragmented;
    httpd_ws_type_t type;
    uint8_t *payload;
    size_t len;
} httpd_ws_frame_t;

typedef enum {
    HTTPD_WS_CLIENT_INVALID = 0x0,
    HTTPD_WS_CLIENT_HTTP = 0x1,
    HTTPD_WS_CLIENT_WEBSOCKET = 0x2,
} httpd_ws_client_info_t;

/* What a browser sees on one TCP connection. */
typedef struct {
    int id;
    bool audio;             /* audio WebSocket (true) or plain HTTP keep-alive (false) */
    bool accepted;
    int fd;
    bool wants_upgrade;     /* upgrade request waiting in the socket */
    bool wants_close;       /* WebSocket CLOSE frame waiting in the socket */
    size_t close_payload;   /* status code and reason of that frame, still unread */
    bool eof;               /* the peer vanished without a CLOSE frame: the socket reads end-of-file */
    int http_requests;      /* plain requests waiting in the socket */
    bool client_closed;
    bool server_closed;
    uint64_t server_closed_us;
    bool got_101;
    bool got_ready;
    int binary_frames;
    int frames_before_101;
    int binary_before_ready;
    int foreign_frames;
    int ws_frames_on_http;
    int http_responses;
    uint64_t last_binary_us;
    int sender_task;
} conn_t;

typedef struct {
    int fd;
    bool ws_handshake_done;
    bool ws_close;
    bool lru_socket;
    uint64_t lru_counter;
    conn_t *conn;
} sock_db_t;

typedef struct httpd_req {
    httpd_handle_t handle;
    sock_db_t *sd;
    httpd_ws_type_t ws_type;    /* httpd_ws_get_frame_type() */
} httpd_req_t;

static struct {
    sock_db_t sd[HTTPD_MAX_SESSIONS];
    int active;
    uint64_t lru_counter;
    struct { httpd_work_fn_t fn; void *arg; } ctrl[CTRL_QUEUE];
    int ctrl_head;
    int ctrl_count;
    conn_t *backlog[MAX_CONNS];
    int backlog_head;
    int backlog_count;
    bool socket_used[LWIP_MAX_SOCKETS];
    int wake;               /* address used as the "select" wake object */
} httpd;

static conn_t g_conns[MAX_CONNS];
static int g_conn_count;

static void httpd_wake(void) { sim_wake(&httpd.wake); }

static sock_db_t *httpd_sess_get(int fd)
{
    for (int i = 0; i < HTTPD_MAX_SESSIONS; ++i) {
        if (httpd.sd[i].fd == fd && fd >= 0) return &httpd.sd[i];
    }
    return NULL;
}

static int httpd_req_to_sockfd(httpd_req_t *req)
{
    return req->sd->fd;
}

static esp_err_t httpd_queue_work(httpd_handle_t handle, httpd_work_fn_t fn, void *arg)
{
    (void)handle;
    if (httpd.ctrl_count >= CTRL_QUEUE) return ESP_FAIL;
    const int slot = (httpd.ctrl_head + httpd.ctrl_count) % CTRL_QUEUE;
    httpd.ctrl[slot].fn = fn;
    httpd.ctrl[slot].arg = arg;
    httpd.ctrl_count++;
    httpd_wake();
    return ESP_OK;
}

static void httpd_sess_delete(sock_db_t *session)
{
    if (session->fd < 0) return;
    sim_trace("httpd: close fd=%d (connection %d)", session->fd, session->conn ? session->conn->id : -1);
    httpd.socket_used[session->fd - LWIP_SOCKET_OFFSET] = false;
    if (session->conn && !session->conn->server_closed) {
        session->conn->server_closed = true;
        session->conn->server_closed_us = sim.now_us;
    }
    session->conn = NULL;
    session->fd = -1;
    httpd.active--;
    if (httpd.active == 0) httpd.lru_counter = 0;
}

/* httpd_sess_close(): the deferred close, addressed to a session *slot*. */
static void httpd_sess_close_work(void *arg)
{
    sock_db_t *session = (sock_db_t *)arg;
    if (!session->lru_counter && !session->lru_socket) return;
    session->lru_socket = false;
    httpd_sess_delete(session);
}

static esp_err_t httpd_sess_trigger_close(httpd_handle_t handle, int fd)
{
    sim_step();
    sock_db_t *session = httpd_sess_get(fd);
    if (!session) return ESP_ERR_NOT_FOUND;
    return httpd_queue_work(handle, httpd_sess_close_work, session);
}

static esp_err_t httpd_sess_update_lru_counter(httpd_handle_t handle, int fd)
{
    (void)handle;
    sim_step();
    sock_db_t *session = httpd_sess_get(fd);
    if (!session) return ESP_ERR_NOT_FOUND;
    session->lru_counter = ++httpd.lru_counter;
    return ESP_OK;
}

static httpd_ws_client_info_t httpd_ws_get_fd_info(httpd_handle_t handle, int fd)
{
    (void)handle;
    sim_step();
    sock_db_t *session = httpd_sess_get(fd);
    if (!session) return HTTPD_WS_CLIENT_INVALID;
    return session->ws_handshake_done && !session->ws_close ? HTTPD_WS_CLIENT_WEBSOCKET : HTTPD_WS_CLIENT_HTTP;
}

/* httpd_ws_recv_frame(): with max_len 0 it reads the frame header and reports
 * the payload length; called again it reads the payload. */
static esp_err_t httpd_ws_recv_frame(httpd_req_t *req, httpd_ws_frame_t *frame, size_t max_len)
{
    conn_t *c = req->sd->conn;
    sim_step();
    if (frame->len == 0) {
        frame->type = req->ws_type;
        frame->final = true;
        if (c->eof) return ESP_FAIL;            /* "Failed to receive the second byte" */
        frame->len = c->close_payload;
    }
    if (frame->len > max_len) return max_len == 0 ? ESP_OK : ESP_ERR_INVALID_SIZE;
    if (frame->len == 0) return ESP_OK;
    if (frame->payload == NULL) return ESP_FAIL;
    memset(frame->payload, 0, frame->len);
    c->close_payload = 0;
    return ESP_OK;
}

/* Writes one WebSocket frame to whatever session owns `fd` right now. */
static esp_err_t httpd_ws_send_frame_async_from(int fd, const httpd_ws_frame_t *frame, int origin_task)
{
    sock_db_t *session = httpd_sess_get(fd);
    if (!session) return ESP_ERR_INVALID_ARG;
    conn_t *c = session->conn;
    if (!c->audio) {
        c->ws_frames_on_http++;
    } else if (!c->got_101) {
        c->frames_before_101++;
    } else {
        if (c->sender_task >= 0 && origin_task != c->sender_task) c->foreign_frames++;
        if (frame->type == HTTPD_WS_TYPE_TEXT) {
            c->got_ready = true;
        } else if (frame->type == HTTPD_WS_TYPE_BINARY) {
            if (!c->got_ready) c->binary_before_ready++;
            c->binary_frames++;
            c->last_binary_us = sim.now_us;
        }
    }
    return ESP_OK;
}

typedef struct {
    int fd;
    httpd_ws_frame_t frame;
    int origin_task;
    bool done;
    esp_err_t result;
} ws_transfer_t;

static void httpd_ws_send_cb(void *arg)
{
    ws_transfer_t *transfer = (ws_transfer_t *)arg;
    sim_sleep(sim_range(30, 300));
    transfer->result = httpd_ws_send_frame_async_from(transfer->fd, &transfer->frame, transfer->origin_task);
    transfer->done = true;
    sim_wake(transfer);
}

/* httpd_ws_send_data(): queue the frame for the server task and wait for it. */
static esp_err_t httpd_ws_send_data(httpd_handle_t handle, int fd, httpd_ws_frame_t *frame)
{
    sim_step();
    ws_transfer_t transfer = { .fd = fd, .frame = *frame, .origin_task = sim.current->id };
    if (httpd_queue_work(handle, httpd_ws_send_cb, &transfer) != ESP_OK) return ESP_FAIL;
    while (!transfer.done) (void)sim_wait(&transfer, SIM_FOREVER);
    return transfer.result;
}

/* ------------------------------------------------------------------------ */
/* Radio audio and transmitter stubs                                         */
/* ------------------------------------------------------------------------ */

#include "ft710_audio.h"

static SemaphoreHandle_t s_status_mutex;
static StreamBufferHandle_t s_pcm_stream;
static bool s_pcm_consumer_active;
static ft710_audio_status_t s_status;
static unsigned g_teardown_wait_permille;    /* how often releasing the transmitter has to wait for CAT */

static void status_lock(void) { if (s_status_mutex != NULL) (void)xSemaphoreTake(s_status_mutex, portMAX_DELAY); }
static void status_unlock(void) { if (s_status_mutex != NULL) (void)xSemaphoreGive(s_status_mutex); }

void ft710_audio_get_status(ft710_audio_status_t *status)
{
    status_lock();
    *status = s_status;
    status_unlock();
}

bool ft710_audio_tx_half_duplex_requested(void) { return false; }
static void ft710_audio_tx_input_reset(void) { sim_step(); }
static void ft8_tune_request_stop(const char *reason) { (void)reason; sim_step(); }
static void ft8_tx_request_stop(const char *reason) { (void)reason; sim_step(); }
static void digital_tx_request_stop(const char *reason) { (void)reason; sim_step(); }
static bool ft8_tx_is_running(void) { return false; }
static bool digital_tx_is_running(void) { return false; }
static void ft8_waveform_clear(void) { sim_step(); }
static void digital_waveform_clear(void) { sim_step(); }

static esp_err_t manual_audio_tx_set(bool enabled)
{
    (void)enabled;
    sim_step();
    /* In RX this returns at once; while transmitting it waits for the CAT
     * command that releases PTT. */
    if (sim_random() % 1000U < g_teardown_wait_permille) sim_sleep(sim_range(2000, 250000));
    return ESP_OK;
}

/* The USB audio callback: 8 packets of 96 bytes every 8 ms while a consumer is attached. */
static void capture_task(void *arg)
{
    (void)arg;
    static uint8_t batch[768];
    for (;;) {
        sim_sleep(8000);
        status_lock();
        const bool consumer = s_pcm_consumer_active;
        status_unlock();
        if (consumer) (void)xStreamBufferSend(s_pcm_stream, batch, sizeof(batch), 0);
    }
}

/* ------------------------------------------------------------------------ */
/* Firmware code under test                                                  */
/* ------------------------------------------------------------------------ */

#include "audio_ws_under_test.inc"

/* ------------------------------------------------------------------------ */
/* The server task: one pass of httpd_server() per loop                      */
/* ------------------------------------------------------------------------ */

static bool session_readable(const sock_db_t *session)
{
    const conn_t *c = session->conn;
    return session->fd >= 0 && c != NULL &&
        (c->wants_upgrade || c->wants_close || c->close_payload > 0 || c->eof || c->http_requests > 0);
}

/* httpd_req_cleanup(): a session marked by a CLOSE frame gets a deferred close. */
static void httpd_req_cleanup_model(sock_db_t *session)
{
    if (session->ws_close) (void)httpd_sess_trigger_close(NULL, session->fd);
}

/* httpd_sess_process(): ESP_OK keeps the session, anything else deletes it. */
static esp_err_t httpd_sess_process_model(sock_db_t *session)
{
    conn_t *c = session->conn;
    httpd_req_t req = { .handle = &httpd, .sd = session };
    if (session->ws_handshake_done) {
        if (session->ws_close) {
            /* "WS was marked close": nothing is read, the input stays in the
             * socket, and the request still ends with httpd_req_cleanup(). */
            httpd_req_cleanup_model(session);
            session->lru_counter = ++httpd.lru_counter;
            return ESP_OK;
        }
        if (!c->wants_close && !c->eof) return ESP_OK;
        /* httpd_ws_get_frame_type(): a CLOSE frame, or a socket that reads
         * nothing, which the server also treats as CLOSE. */
        c->wants_close = false;
        req.ws_type = HTTPD_WS_TYPE_CLOSE;
        session->ws_close = true;
        sim_sleep(sim_range(20, 200));
        const esp_err_t ret = audio_ws_handler_head(&req);   /* the first step of audio_ws_handler() */
        httpd_req_cleanup_model(session);
        if (ret != ESP_OK) return ret;
        session->lru_counter = ++httpd.lru_counter;
        return ESP_OK;
    }
    if (c->wants_upgrade) {
        c->wants_upgrade = false;
        sim_sleep(sim_range(200, 1500));
        c->got_101 = true;                      /* httpd_ws_respond_server_handshake() */
        session->ws_handshake_done = true;
        g_last_sender_task = -1;
        const esp_err_t ret = audio_ws_post_handshake(&req);
        c->sender_task = g_last_sender_task;
        if (ret != ESP_OK) return ESP_FAIL;
        session->lru_counter = ++httpd.lru_counter;
        return ESP_OK;
    }
    if (c->http_requests > 0) {
        c->http_requests--;
        sim_sleep(sim_range(1000, 6000));       /* e.g. GET /api/v1/log/status */
        c->http_responses++;
        session->lru_counter = ++httpd.lru_counter;
        sim_wake(c);
    }
    return ESP_OK;
}

static void httpd_accept_model(void)
{
    if (httpd.backlog_count == 0) return;
    conn_t *c = httpd.backlog[httpd.backlog_head];
    httpd.backlog_head = (httpd.backlog_head + 1) % MAX_CONNS;
    httpd.backlog_count--;
    int index = -1;
    for (int i = 0; i < LWIP_MAX_SOCKETS; ++i) {
        if (!httpd.socket_used[i]) { index = i; break; }   /* lwIP: lowest free socket */
    }
    sock_db_t *session = NULL;
    for (int i = 0; i < HTTPD_MAX_SESSIONS; ++i) {
        if (httpd.sd[i].fd < 0) { session = &httpd.sd[i]; break; }   /* httpd_sess_get_free() */
    }
    if (index < 0 || session == NULL) {
        fprintf(stderr, "model error: out of sockets\n");
        sim_finish(OUT_SETUP);
    }
    httpd.socket_used[index] = true;
    memset(session, 0, sizeof(*session));
    session->fd = LWIP_SOCKET_OFFSET + index;
    session->lru_counter = httpd.lru_counter;
    session->conn = c;
    httpd.active++;
    c->accepted = true;
    c->fd = session->fd;
    sim_trace("httpd: accepted connection %d as fd=%d", c->id, c->fd);
    sim_wake(c);
}

static void httpd_task(void *arg)
{
    (void)arg;
    for (;;) {
        /* select() */
        for (;;) {
            bool any = httpd.ctrl_count > 0 || httpd.backlog_count > 0;
            for (int i = 0; i < HTTPD_MAX_SESSIONS && !any; ++i) any = session_readable(&httpd.sd[i]);
            if (any) break;
            (void)sim_wait(&httpd.wake, SIM_FOREVER);
        }
        sim_step();
        const bool ctrl_ready = httpd.ctrl_count > 0;
        const bool listen_ready = httpd.backlog_count > 0;
        bool readable[HTTPD_MAX_SESSIONS];
        for (int i = 0; i < HTTPD_MAX_SESSIONS; ++i) readable[i] = session_readable(&httpd.sd[i]);

        /* Case 0: one control message. */
        if (ctrl_ready) {
            const httpd_work_fn_t fn = httpd.ctrl[httpd.ctrl_head].fn;
            void *work_arg = httpd.ctrl[httpd.ctrl_head].arg;
            httpd.ctrl_head = (httpd.ctrl_head + 1) % CTRL_QUEUE;
            httpd.ctrl_count--;
            fn(work_arg);
        }
        /* Case 1: sessions with data, in table order. */
        for (int i = 0; i < HTTPD_MAX_SESSIONS; ++i) {
            sock_db_t *session = &httpd.sd[i];
            if (session->fd < 0 || !readable[i]) continue;
            if (httpd_sess_process_model(session) != ESP_OK) httpd_sess_delete(session);
        }
        /* Case 2: one new connection. */
        if (listen_ready) {
            sim_sleep(sim_range(50, 200));
            httpd_accept_model();
        }
    }
}

/* ------------------------------------------------------------------------ */
/* Browser side                                                              */
/* ------------------------------------------------------------------------ */

static conn_t *client_connect(bool audio)
{
    conn_t *c = &g_conns[g_conn_count];
    memset(c, 0, sizeof(*c));
    c->id = g_conn_count++;
    c->audio = audio;
    c->fd = -1;
    c->sender_task = -1;
    c->wants_upgrade = audio;
    httpd.backlog[(httpd.backlog_head + httpd.backlog_count) % MAX_CONNS] = c;
    httpd.backlog_count++;
    sim_trace("client: connection %d opened (%s)", c->id, audio ? "audio WebSocket" : "HTTP");
    httpd_wake();
    return c;
}

/* socket.close(): a CLOSE frame, with a status code and reason if the page gave one. */
static void client_close_websocket(conn_t *c, size_t payload)
{
    if (c->client_closed) return;
    c->client_closed = true;
    sim_trace("client: connection %d sends CLOSE (%u payload bytes)", c->id, (unsigned)payload);
    if (!c->server_closed) {
        c->wants_close = true;
        c->close_payload = payload;
        httpd_wake();
    }
}

/* The tab is gone without a closing handshake: the socket just ends. */
static void client_vanish(conn_t *c)
{
    if (c->client_closed) return;
    c->client_closed = true;
    sim_trace("client: connection %d vanishes", c->id);
    if (!c->server_closed) {
        c->eof = true;
        httpd_wake();
    }
}

static bool wait_until_streaming(conn_t *c, uint64_t timeout_us)
{
    const uint64_t deadline = sim.now_us + timeout_us;
    while (sim.now_us < deadline) {
        if (c->got_ready && c->binary_frames >= 4) return true;
        if (c->server_closed) return false;
        sim_sleep(1000);
    }
    return false;
}

/* The request loop of the unfixed console pages: one request after another. */
static void flood_task(void *arg)
{
    conn_t *c = (conn_t *)arg;
    while (!c->accepted) (void)sim_wait(c, 5000);
    for (;;) {
        c->http_requests++;
        httpd_wake();
        const int seen = c->http_responses;
        while (c->http_responses == seen && !c->server_closed) (void)sim_wait(c, 50000);
        if (c->server_closed) sim_task_exit();
        sim_sleep(sim_range(100, 1000));
    }
}

static int count_senders_alive(void)
{
    int alive = 0;
    for (int i = 0; i < sim.count; ++i) {
        if (sim.tasks[i].is_sender && sim.tasks[i].state != T_DONE) alive++;
    }
    return alive;
}

static int judge(conn_t *owner)
{
    for (int i = 0; i < g_conn_count; ++i) {
        if (g_conns[i].frames_before_101 > 0 || g_conns[i].ws_frames_on_http > 0) return OUT_GARBAGE;
    }
    if (owner->server_closed) return OUT_KILLED;
    if (!owner->got_ready) return OUT_NO_READY;
    if (owner->binary_frames == 0 || sim.now_us - owner->last_binary_us > 100000) return OUT_NO_AUDIO;
    if (s_audio_ws_fd != owner->fd || !s_pcm_consumer_active || count_senders_alive() != 1) return OUT_STATE;
    if (owner->foreign_frames > 0 || owner->binary_before_ready > 0) return OUT_FOREIGN;
    return OUT_OK;
}

typedef struct {
    int scenario;
    int64_t delay_us;       /* new connection opens this long after the old one closes (negative: before) */
    bool flood;
    bool lower_fd_free;     /* a lower descriptor is free, so the new connection does not reuse the old one */
} trial_t;

/* Scenario 1: the owner closes, another tab connects `delay` later.
 * Scenario 2: the server drops the owner without telling the firmware (LRU
 *             purge), then another tab connects `delay` later.
 * Scenario 3: several hand-overs in a row with random gaps.
 * Scenario 4: the owner vanishes without a CLOSE frame, another tab connects
 *             `delay` later.
 * Scenario 5: the owner closes (odd seeds: vanishes) and nobody takes over. */
static void scenario_task(void *arg)
{
    const trial_t *trial = (const trial_t *)arg;
    conn_t *spare = NULL;
    if (trial->lower_fd_free) {
        spare = client_connect(false);
        while (!spare->accepted) (void)sim_wait(spare, 5000);
    }
    if (trial->flood) {
        conn_t *flood = client_connect(false);
        (void)sim_spawn("flood", flood_task, flood);
    }
    conn_t *owner = client_connect(true);
    if (!wait_until_streaming(owner, 2000000)) sim_finish(OUT_SETUP);
    if (spare != NULL) {
        /* The idle keep-alive connection goes away: its lower descriptor is free now. */
        sock_db_t *session = httpd_sess_get(spare->fd);
        if (session) { session->lru_socket = true; (void)httpd_queue_work(NULL, httpd_sess_close_work, session); }
        sim_sleep(20000);
    }
    sim_sleep(sim_range(0, 8000));

    if (trial->scenario == 5) {
        if (sim_random() % 2U) client_vanish(owner);
        else client_close_websocket(owner, sim_random() % 2U ? 24 : 0);
        sim_sleep(sim_range(500000, 700000));
        /* Nothing may be left behind: no owner, no sender task, PCM stream closed. */
        if (!owner->server_closed) sim_finish(OUT_STATE);
        if (s_audio_ws_fd != -1 || s_pcm_consumer_active || count_senders_alive() != 0) sim_finish(OUT_STATE);
        sim_finish(OUT_OK);
    }

    const int rounds = trial->scenario == 3 ? 6 : 1;
    for (int round = 0; round < rounds; ++round) {
        const int64_t delay = trial->scenario == 3 ? (int64_t)sim_range(0, 150000) - 20000 : trial->delay_us;
        conn_t *next = NULL;
        if (delay < 0) {
            next = client_connect(true);
            sim_sleep((uint64_t)(-delay));
        }
        if (trial->scenario == 2) {
            sock_db_t *session = httpd_sess_get(owner->fd);
            if (session && !owner->server_closed) {
                sim_trace("server: dropping connection %d without a CLOSE frame", owner->id);
                session->lru_socket = true;
                (void)httpd_queue_work(NULL, httpd_sess_close_work, session);
            }
            owner->client_closed = true;
        } else if (trial->scenario == 4) {
            client_vanish(owner);
        } else {
            /* The main page closes with a reason text, the console pages without. */
            client_close_websocket(owner, sim_random() % 2U ? 24 : 0);
        }
        if (delay >= 0) {
            sim_sleep((uint64_t)delay);
            next = client_connect(true);
        }
        owner = next;
        sim_sleep(sim_range(500000, 700000));
        const int verdict = judge(owner);
        if (verdict != OUT_OK) sim_finish(verdict);
    }
    sim_finish(OUT_OK);
}

static int run_trial(const trial_t *trial, uint64_t seed, unsigned yield_permille, unsigned teardown_wait_permille, bool verbose)
{
    fflush(NULL);
    const pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        alarm(20);
        sim.rng = seed * 0x9E3779B97F4A7C15ULL + 0x1234567ULL;
        if (sim.rng == 0) sim.rng = 1;
        for (int i = 0; i < 8; ++i) (void)sim_random();
        sim.yield_permille = yield_permille;
        sim.verbose = verbose;
        g_teardown_wait_permille = teardown_wait_permille;
        for (int i = 0; i < HTTPD_MAX_SESSIONS; ++i) httpd.sd[i].fd = -1;
        /* Sockets the firmware holds from boot: listener, control pair, mDNS, ... */
        for (int i = 0; i < 6; ++i) httpd.socket_used[i] = true;

        /* ft710_audio_start() and the USB stream coming up. */
        s_status_mutex = xSemaphoreCreateMutex();
        s_pcm_stream = xStreamBufferCreate(16384, 1);
        s_status.streaming = true;
        s_status.device_open = true;
        /* control_api_register() */
        s_server = &httpd;
#ifdef HAVE_AUDIO_WS_READER_MUTEX
        s_audio_ws_reader_mutex = xSemaphoreCreateMutex();
#endif
        static trial_t child_trial;
        child_trial = *trial;
        pthread_mutex_lock(&sim.lock);
        (void)sim_spawn("httpd", httpd_task, NULL);
        (void)sim_spawn("usb-audio", capture_task, NULL);
        (void)sim_spawn("browser", scenario_task, &child_trial);
        sim_dispatch();
        pthread_mutex_unlock(&sim.lock);
        for (;;) pause();
    }
    int status = 0;
    if (waitpid(pid, &status, 0) < 0) return -1;
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    return -1;
}

/* ------------------------------------------------------------------------ */
/* Command line                                                              */
/* ------------------------------------------------------------------------ */

static long arg_long(int argc, char **argv, const char *name, long fallback)
{
    for (int i = 1; i + 1 < argc; ++i) {
        if (strcmp(argv[i], name) == 0) return strtol(argv[i + 1], NULL, 10);
    }
    return fallback;
}

int main(int argc, char **argv)
{
    const int scenario = (int)arg_long(argc, argv, "--scenario", 1);
    const long delay_min_ms = arg_long(argc, argv, "--delay-min", -20);
    const long delay_max_ms = arg_long(argc, argv, "--delay-max", 160);
    const long delay_step_ms = arg_long(argc, argv, "--delay-step", 2);
    const long seeds = arg_long(argc, argv, "--seeds", 4);
    const long first_seed = arg_long(argc, argv, "--first-seed", 1);
    const unsigned yield_permille = (unsigned)arg_long(argc, argv, "--yield", 150);
    const unsigned teardown_wait = (unsigned)arg_long(argc, argv, "--teardown-wait", 0);
    const bool flood = arg_long(argc, argv, "--flood", 0) != 0;
    const bool lower_fd_free = arg_long(argc, argv, "--lower-fd-free", 0) != 0;
    const bool verbose = arg_long(argc, argv, "--verbose", 0) != 0;
    const bool histogram = arg_long(argc, argv, "--histogram", 0) != 0;

    long counts[OUT_COUNT_END + 1] = { 0 };
    long total = 0;
    long errors = 0;
    /* Scenarios 3 and 5 do not use the delay: one row is enough. */
    const long last_delay_ms = scenario == 3 || scenario == 5 ? delay_min_ms : delay_max_ms;
    for (long delay_ms = delay_min_ms; delay_ms <= last_delay_ms; delay_ms += delay_step_ms) {
        long row[OUT_COUNT_END + 1] = { 0 };
        for (long seed = first_seed; seed < first_seed + seeds; ++seed) {
            const trial_t trial = { .scenario = scenario, .delay_us = delay_ms * 1000, .flood = flood, .lower_fd_free = lower_fd_free };
            const uint64_t trial_seed = (uint64_t)seed * 1000003ULL + (uint64_t)(delay_ms + 1000) * 7919ULL + (uint64_t)scenario;
            const int outcome = run_trial(&trial, trial_seed, yield_permille, teardown_wait, verbose);
            total++;
            if (outcome < 0 || outcome > OUT_COUNT_END || (outcome != OUT_OK && outcome < OUT_CRASH)) { errors++; continue; }
            counts[outcome]++;
            row[outcome]++;
        }
        if (histogram) {
            printf("delay %4ld ms:", delay_ms);
            for (int code = 0; code <= OUT_COUNT_END; ++code) {
                if (row[code]) printf(" %s=%ld", outcome_name(code), row[code]);
            }
            printf("\n");
        }
    }
    printf("RESULT scenario=%d trials=%ld", scenario, total);
    for (int code = 0; code <= OUT_COUNT_END; ++code) {
        if (code == OUT_OK || counts[code]) printf(" %s=%ld", outcome_name(code), counts[code]);
    }
    if (errors) printf(" error=%ld", errors);
    printf("\n");
    return (errors || counts[OUT_OK] != total) ? 1 : 0;
}
