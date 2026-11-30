from django.http import JsonResponse
from django.db import connections
from django.db.utils import DatabaseError
from django.views.decorators.http import require_POST, require_GET, require_http_methods
from django.views.decorators.csrf import csrf_exempt
from django.core.exceptions import ValidationError
from django.db import transaction
from django.core.signing import Signer, BadSignature
from django.core import signing
from django.utils import timezone
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
import json
import random
import string
from feedback_app.serializers import LoginSerializer, FeedbackSerializer, AcademicSubjectSerializer, FacultyTeacherSerializer, AcademicAllocationSerializer, StaffUserSerializer
from feedback_app.models import Feedback_Response, Feedback_SubmissionLog, Academic_Allocation, Faculty_Teacher, AccessGrant
from django.db.models import F, Q
from functools import wraps
from feedback_app.auth import generate_jwt, jwt_required, jwt_admin_required, jwt_hod_or_admin_required
from feedback_app.date_filters import validate_date_range, apply_feedback_date_filter, get_allowed_ranges
from feedback_app.academic_sessions import normalize_academic_session

ACCESS_GRANT_SALT = "student_feedback_access_grant_v1"

def format_iso_ist(dt):
    """Safely format datetime in Asia/Kolkata (IST) ISO format with timezone offset."""
    if not dt:
        return None
    if timezone.is_naive(dt):
        dt = timezone.make_aware(dt, timezone.get_current_timezone())
    return timezone.localtime(dt).isoformat()

def create_opaque_access_token(grant):
    """
    Generate an opaque, cryptographically signed token string hiding all parameters.
    """
    return signing.dumps({"t": grant.grant_token}, salt=ACCESS_GRANT_SALT)

def get_user_branches(user):
    """Safely extract normalized list of branches assigned to a StaffUser."""
    branches = getattr(user, 'branches', [])
    if isinstance(branches, str):
        try:
            branches = json.loads(branches)
        except Exception:
            branches = [b.strip() for b in branches.split(',') if b.strip()]
    if not isinstance(branches, list):
        branches = []
    return [str(b).strip() for b in branches if str(b).strip()]


def resolve_grant_from_access_token(access_token_str):
    """
    Extract grant_token from opaque signed string and fetch AccessGrant from DB.
    Validates signature, expiration, active status, and response limits.
    Returns (grant, None, 200) on success, or (None, error_message, status_code) on failure.
    Expired/deactivated records are kept in the database for auditing.
    """
    if not access_token_str or not isinstance(access_token_str, str):
        return None, "Missing access token.", 400
    
    try:
        data = signing.loads(access_token_str, salt=ACCESS_GRANT_SALT)
        grant_token = data.get("t")
        if not grant_token:
            return None, "Invalid access token payload.", 400
    except Exception:
        return None, "Invalid or tampered access link.", 403
    
    try:
        grant = AccessGrant.objects.get(grant_token=grant_token)
    except AccessGrant.DoesNotExist:
        return None, "Access grant not found or revoked.", 404
    
    if not grant.is_active:
        return None, "This feedback link has been deactivated.", 403
    
    if grant.is_expired():
        return None, "Feedback link has expired. Please request a new link.", 403
    
    if grant.is_limit_reached():
        return None, "Maximum feedback responses reached for this link.", 403
        
    return grant, None, 200

# Legacy fallback token
CURRENT_ACCESS_TOKEN = "AITR0827"



def apply_role_filters(user, queryset, model):
    """
    Apply filtering based on user role.
    Admins see everything. HODs see only their assigned department/branches.
    """
    if not user or not hasattr(user, 'role') or user.role == 'admin':
        return queryset

    if user.role == 'hod':
        model_name = model.__name__
        
      
        if model_name == 'StaffUser':
            return queryset.none()
            
        if model_name == 'Faculty_Teacher':
            return queryset
            
        elif model_name == 'Academic_Subject':
            from django.db.models import Q
            if not user.branches:
                return queryset.none()
            q = Q()
            for b in user.branches:
                q |= Q(branches__contains=[b])
            return queryset.filter(q)
        
        elif model_name == 'Academic_Allocation':
            return queryset.filter(TargetBranch__in=user.branches)
            
        elif model_name in ['Feedback_Response', 'Feedback_SubmissionLog']:
            return queryset.filter(AllocationID__TargetBranch__in=user.branches)
            
    return queryset

# login api 
@csrf_exempt
@require_POST
def login(request):
    # robust body parsing
    content_type = request.META.get('CONTENT_TYPE', '') or request.META.get('HTTP_CONTENT_TYPE', '')
    raw_body = request.body or b''
    payload = {}

    if raw_body:
        try:
            s = raw_body.decode('utf-8').strip()
        except Exception:
            s = ''
        try_json = False
        if 'application/json' in content_type:
            try_json = True
        else:
            if s.startswith('{') or s.startswith('['):
                try_json = True

        if try_json:
            try:
                payload = json.loads(s or '{}')
            except Exception:
                return JsonResponse({'status': 'error', 'error': 'invalid JSON'}, status=400)
        else:
            payload = request.POST.dict()
    else:
        payload = request.POST.dict() or request.GET.dict()

    access_provided = payload.get('access') or request.GET.get('access')
    fingerprint = payload.get('fingerprint')

    # Standalone or manual login without valid access link is strictly prohibited
    if not access_provided:
        return JsonResponse({
            'status': 'error',
            'error': 'Unauthorized access. A valid authorized feedback access link is required.'
        }, status=403)

    # ── Security Check: Verify Access Grant ────────────────────────────────────
    grant, err_msg, status_code = resolve_grant_from_access_token(access_provided)
    if not grant:
        return JsonResponse({'status': 'error', 'error': err_msg}, status=status_code)

    # Auto-fill / verify class fields from the authorized grant
    session = grant.session
    branch = grant.branch
    year = grant.year
    semester = grant.semester
    section = grant.section

    # If client passed class parameters, ensure they match the authorized grant
    client_branch = payload.get('branch') or payload.get('Branch')
    client_year = payload.get('year') or payload.get('Year')
    client_sem = payload.get('semester') or payload.get('Semester')
    client_sec = payload.get('section') or payload.get('Section')

    if client_branch and client_branch.lower() != branch.lower():
        return JsonResponse({'status': 'error', 'error': 'Class branch mismatch with authorized access grant.'}, status=403)
    if client_year and int(client_year) != int(year):
        return JsonResponse({'status': 'error', 'error': 'Class year mismatch with authorized access grant.'}, status=403)
    if client_sem and int(client_sem) != int(semester):
        return JsonResponse({'status': 'error', 'error': 'Class semester mismatch with authorized access grant.'}, status=403)
    if client_sec and int(client_sec) != int(section):
        return JsonResponse({'status': 'error', 'error': 'Class section mismatch with authorized access grant.'}, status=403)

    # Use fingerprint as ID if provided, otherwise fallback to random
    student_id = fingerprint if fingerprint else 'STU-' + ''.join(random.choices(string.ascii_uppercase + string.digits, k=8))

    # Generate JWT with class info and grant_token
    token = generate_jwt({
        'enrollment': student_id,
        'session': session,
        'branch': branch,
        'year': year,
        'semester': semester,
        'section': section,
        'name': f"Guest Student ({student_id[:8]})",
        'grant_token': grant.grant_token
    }, user_type='student')

    return JsonResponse({
        'status': 'ok',
        'message': 'login successful',
        'EnrollmentNo': student_id,
        'FullName': f"Guest Student ({student_id[:8]})",
        'session': session,
        'branch': branch,
        'year': year,
        'semester': semester,
        'section': section,
        'access': token,
    })

# logout api

@csrf_exempt
@require_POST
def logout(request):
    # Clear session data
    request.session.flush()

    # Remove cookie from client
    response = JsonResponse({"status": "ok", "message": "logged out successfully"})
    response.delete_cookie('sessionid')

    return response

@csrf_exempt
@require_http_methods(["PATCH"])
@jwt_hod_or_admin_required
def admin_change_password(request):
    """API for changing password, requiring old password confirmation"""
    try:
        user = request.user
        payload = json.loads(request.body)
        
        old_password = payload.get("old_password")
        new_password = payload.get("password")
        
        if not old_password or not new_password:
            return JsonResponse({'status': 'error', 'error': 'current and new passwords are required'}, status=400)
            
        if len(new_password) < 6:
            return JsonResponse({'status': 'error', 'error': 'new password must be at least 6 characters'}, status=400)
            
        # Verify old password
        if not user.check_password(old_password):
            return JsonResponse({'status': 'error', 'error': 'incorrect current password'}, status=400)
            
        # Set and save
        user.set_password(new_password)
        user.is_first_login = False
        user.save()
        
        return JsonResponse({'status': 'ok', 'message': 'password updated successfully'})
    except Exception as e:
        return JsonResponse({'status': 'error', 'error': str(e)}, status=400)



@require_GET
@jwt_required
def my_teachers(request):
    """
    Return subjects and their assigned teachers for the logged-in student.
    Matches student Branch, Year, Section, and Semester with Academic_Allocation.
    """

    session = request.jwt_payload.get("session")
    enrollment = request.jwt_payload.get("enrollment")
    branch = request.jwt_payload.get("branch")
    year = request.jwt_payload.get("year")
    semester = request.jwt_payload.get("semester")
    section = request.jwt_payload.get("section")

    if not enrollment or not branch or not year or not semester or not section or not session:
        return JsonResponse({"status": "error", "error": "invalid token payload"}, status=401)

    qs = Academic_Allocation.objects.select_related("TeacherID", "SubjectCode") \
        .filter(
            AcademicSession=session,
            TargetBranch__iexact=branch,
            Target_Year=year,
            Target_Section=section,
            Target_Semester=semester
        ) \
    .order_by("SubjectCode__SubjectCode")

    # Get all submitted allocations for this student to show status
    submitted_allocations = set(
        Feedback_SubmissionLog.objects.filter(EnrollmentNo=enrollment)
        .values_list("AllocationID", flat=True)
    )

    subjects_map = {}

    for alloc in qs:
        subj = alloc.SubjectCode
        teacher = alloc.TeacherID

        if not subj or not teacher:
            continue

        key = subj.SubjectCode

        if key not in subjects_map:
            subjects_map[key] = {
                "subject_code": subj.SubjectCode,
                "subject_name": subj.SubjectName,
                "semester": subj.Semester,
                "branches": subj.branches,
                "teachers": []
            }

        subjects_map[key]["teachers"].append({
            "allocation_id": alloc.AllocationID,
            "teacher_id": teacher.TeacherID,
            "teacher_name": teacher.FullName,
            "designation": teacher.Designation,
            "is_submitted": alloc.AllocationID in submitted_allocations
        })

    return JsonResponse({
        "status": "ok",
        "enrollment": enrollment,
        "branch": branch,
        "year": year,
        "semester": semester,
        "section": section,
        "subjects": list(subjects_map.values())
    })



@csrf_exempt
@require_POST
@jwt_required
def submit_feedback(request):
    """
    Student submits feedback using allocation_id + subject_code.
    Backend verifies allocation matches student class + subject.
    Supports JSON, form-data, form-urlencoded.
    """

    # -------------------------------------
    # 1. Parse Input (JSON OR FORM)
    # -------------------------------------
    raw_body = request.body or b""
    payload = {}

    content_type = request.META.get("CONTENT_TYPE", "")
    is_json = "application/json" in content_type

    if raw_body:
        text = raw_body.decode("utf-8").strip()

        if is_json or text.startswith("{"):  # JSON input
            try:
                payload = json.loads(text)
            except Exception:
                return JsonResponse({"status": "error", "error": "invalid JSON"}, status=400)
        else:
            payload = request.POST.dict()
    else:
        payload = request.POST.dict() or request.GET.dict()

    # -------------------------------------
    # 2. Validate With Serializer
    # -------------------------------------
    form = FeedbackSerializer(data=payload)
    if not form.is_valid():
        return JsonResponse({"status": "error", "errors": form.errors}, status=400)

    allocation_id = form.cleaned_data.get("allocation_id")
    subject_code = form.cleaned_data.get("subject_code")

    ratings = {f"q{i}": form.cleaned_data.get(f"q{i}") for i in range(1, 11)}

    # -------------------------------------
    # 3. Get Student Info from JWT
    # -------------------------------------
    student_session = request.jwt_payload.get("session")
    enrollment_no = request.jwt_payload.get("enrollment")
    student_branch = request.jwt_payload.get("branch")
    student_year = request.jwt_payload.get("year")
    student_semester = request.jwt_payload.get("semester")
    student_section = request.jwt_payload.get("section")

    if not enrollment_no or not student_branch or not student_session:
        return JsonResponse({"status": "error", "error": "invalid token payload"}, status=401)

    # -------------------------------------
    # 4. Lookup Allocation
    # -------------------------------------
    try:
        alloc = Academic_Allocation.objects.select_related("TeacherID", "SubjectCode").get(
            AllocationID=allocation_id
        )
    except Academic_Allocation.DoesNotExist:
        return JsonResponse({
            "status": "error",
            "error": "Invalid allocation_id"
        }, status=404)

    # -------------------------------------
    # 5. Subject must match allocation
    # -------------------------------------
    if alloc.SubjectCode.SubjectCode != subject_code:
        return JsonResponse({
            "status": "error",
            "error": "subject mismatch for allocation_id"
        }, status=403)

    # -------------------------------------
    # 6. Allocation must belong to student's class
    # -------------------------------------
    if (
        alloc.AcademicSession != student_session
        or alloc.TargetBranch.lower() != student_branch.lower()
        or alloc.Target_Year != student_year
        or alloc.Target_Section != student_section
        or alloc.Target_Semester != student_semester
    ):
        return JsonResponse({
            "status": "error",
            "error": "allocation_id does not belong to logged-in student"
        }, status=403)

    # -------------------------------------
    # 7. Check duplicate feedback for this session ID
    # -------------------------------------
    if Feedback_SubmissionLog.objects.filter(
        EnrollmentNo=enrollment_no, AllocationID=alloc
    ).exists():
        return JsonResponse({
            "status": "error",
            "error": "feedback already submitted"
        }, status=409)

    # -------------------------------------
    # 8. Save feedback atomically & check grant limits
    # -------------------------------------
    grant_token = request.jwt_payload.get("grant_token")
    grant = None
    already_counted = False
    try:
        with transaction.atomic():
            if grant_token:
                grant = AccessGrant.objects.select_for_update().filter(grant_token=grant_token).first()
                if not grant or not grant.is_active:
                    return JsonResponse({
                        "status": "error",
                        "error": "Access grant is invalid or has been deactivated."
                    }, status=403)
                if grant.is_expired():
                    return JsonResponse({
                        "status": "error",
                        "error": "Feedback link has expired. Please request a new link."
                    }, status=403)
                # Count unique students per link (not per subject): a student is
                # already counted if they submitted any subject of this link's
                # class since the link was created.
                already_counted = Feedback_SubmissionLog.objects.filter(
                    EnrollmentNo=enrollment_no,
                    Timestamp__gte=grant.created_at,
                    AllocationID__AcademicSession=grant.session,
                    AllocationID__TargetBranch__iexact=grant.branch,
                    AllocationID__Target_Year=grant.year,
                    AllocationID__Target_Semester=grant.semester,
                    AllocationID__Target_Section=grant.section,
                ).exists()

                # Students who already started may finish remaining subjects
                if not already_counted and grant.is_limit_reached():
                    return JsonResponse({
                        "status": "error",
                        "error": "Maximum students reached for this link."
                    }, status=403)

            feedback = Feedback_Response(
                AllocationID=alloc,
                Q1_Rating=ratings["q1"],
                Q2_Rating=ratings["q2"],
                Q3_Rating=ratings["q3"],
                Q4_Rating=ratings["q4"],
                Q5_Rating=ratings["q5"],
                Q6_Rating=ratings["q6"],
                Q7_Rating=ratings["q7"],
                Q8_Rating=ratings["q8"],
                Q9_Rating=ratings["q9"],
                Q10_Rating=ratings["q10"]
            )
            feedback.full_clean()
            feedback.save()

            Feedback_SubmissionLog.objects.create(
                ResponseID=feedback,
                EnrollmentNo=enrollment_no,
                AllocationID=alloc
            )

            if grant_token and grant and not already_counted:
                grant.response_count = F('response_count') + 1
                grant.save(update_fields=['response_count'])

    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": "failed to save feedback",
            "details": str(e)
        }, status=500)

    return JsonResponse({
        "status": "ok",
        "message": "feedback submitted",
        "allocation_id": alloc.AllocationID
    })


@require_GET
@jwt_required
def my_feedbacks(request):
    """
    Return a list of feedbacks submitted by the logged-in student.
    Includes teacher and subject details along with ratings.
    """
    enrollment = request.jwt_payload.get("enrollment")
    
    # Filter logs for this student
    logs = Feedback_SubmissionLog.objects.filter(EnrollmentNo=enrollment).select_related(
        "ResponseID", 
        "AllocationID__TeacherID", 
        "AllocationID__SubjectCode"
    ).order_by("-Timestamp")

    results = []
    for log in logs:
        resp = log.ResponseID
        alloc = log.AllocationID
        teacher = alloc.TeacherID
        subject = alloc.SubjectCode

        results.append({
            "log_id": log.LogID,
            "timestamp": log.Timestamp,
            "teacher_name": teacher.FullName,
            "subject_name": subject.SubjectName,
            "subject_code": subject.SubjectCode,
            "ratings": {
                "q1": resp.Q1_Rating,
                "q2": resp.Q2_Rating,
                "q3": resp.Q3_Rating,
                "q4": resp.Q4_Rating,
                "q5": resp.Q5_Rating,
                "q6": resp.Q6_Rating,
                "q7": resp.Q7_Rating,
                "q8": resp.Q8_Rating,
                "q9": resp.Q9_Rating,
                "q10": resp.Q10_Rating,
            }
        })

    return JsonResponse({
        "status": "ok",
        "feedbacks": results
    })


def check_db_connection_and_list_tables():
    try:
        with connections['default'].cursor() as cur:
            # lightweight check
            cur.execute("SELECT 1")
        print("database connection successful")
    except DatabaseError:
        print("connection failed")

check_db_connection_and_list_tables()


# ============================================
# ADMIN ENDPOINTS
# ============================================

import os
from django.apps import apps

# LEGACY ADMIN DECORATOR REMOVED


from django.contrib.auth import authenticate
from rest_framework_simplejwt.tokens import RefreshToken

@csrf_exempt
def admin_login(request):
    """Admin/HOD login using database credentials"""
    if request.method != 'POST':
        return JsonResponse({"status": "error", "error": "method not allowed"}, status=405)
    
    try:
        payload = json.loads(request.body)
    except:
        return JsonResponse({"status": "error", "error": "invalid JSON"}, status=400)
    
    username = payload.get("username")
    password = payload.get("password")
    
    if not username or not password:
        return JsonResponse({"status": "error", "error": "username and password are required"}, status=400)

    # Use Django's authenticate
    user = authenticate(username=username, password=password)
    
    if user is not None:
        if not user.is_active:
            return JsonResponse({"status": "error", "error": "account is disabled"}, status=403)
        
        # Check if first login
        if user.is_first_login:
            # We can still let them login but signal they MUST change password
            # Or we can block and only allow Password Change API
            pass

        # Generate SimpleJWT tokens
        refresh = RefreshToken.for_user(user)
        
        return JsonResponse({
            'status': 'ok',
            'message': 'login successful',
            'user_id': user.id,
            'username': user.username,
            'role': user.role,
            'branches': user.branches if hasattr(user, 'branches') else [],
            'is_first_login': user.is_first_login,
            'access': str(refresh.access_token),
            'refresh': str(refresh)
        })
    
    return JsonResponse({"status": "error", "error": "invalid credentials"}, status=401)


@require_GET
@jwt_hod_or_admin_required
def admin_list_tables(request):
    """List all database tables"""
    try:
        # Get all models from the app
        models = apps.get_app_config('feedback_app').get_models()
        
        # Filter tables for HOD role
        user_role = getattr(request.user, 'role', 'admin')
        
        tables = []
        for model in models:
            table_name = model._meta.db_table
            model_name = model.__name__
            
            # Exclude internal AccessGrant and HOD-restricted StaffUser table
            if model_name == 'AccessGrant':
                continue
            if user_role == 'hod' and model_name == 'StaffUser':
                continue
            
            # Get row count
            try:
                # Apply role filtering even to the count
                count = apply_role_filters(request.user, model.objects.all(), model).count()
            except:
                count = 0
            
            tables.append({
                "table_name": table_name,
                "model_name": model_name,
                "row_count": count
            })
        
        return JsonResponse({
            "status": "ok",
            "tables": sorted(tables, key=lambda x: x['model_name'])
        })
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)


@require_GET
@jwt_hod_or_admin_required
def admin_get_table_data(request, table_name):
    """Get data from a specific table with optional pagination"""
    try:
        # Find the model by table name
        model = None
        for m in apps.get_app_config('feedback_app').get_models():
            if m._meta.db_table == table_name or m.__name__ == table_name:
                model = m
                break
        
        if not model:
            return JsonResponse({
                "status": "error",
                "error": f"table '{table_name}' not found"
            }, status=404)
        
        # Security: Block HOD from StaffUser table
        if request.user.role == 'hod' and model.__name__ == 'StaffUser':
            return JsonResponse({"status": "error", "error": "Access denied to sensitive table"}, status=403)

        # Get query parameters for sorting and searching
        sort_by = request.GET.get('sort_by')
        order = request.GET.get('order', 'asc')
        filters_str = request.GET.get('filters', '{}')
        q_param = request.GET.get('q', '').strip()
        
        # Initial queryset
        queryset = model.objects.all()
        
        # Apply Role Filtering
        queryset = apply_role_filters(request.user, queryset, model)

        # Optional canonical academic-session filter. Apply it in SQL before
        # count, ordering, and slicing so large tables only return one page.
        session_filter = request.GET.get('session', '').strip()
        if session_filter:
            try:
                session_filter = normalize_academic_session(session_filter)
            except ValueError as exc:
                return JsonResponse({'status': 'error', 'error': str(exc)}, status=400)

            model_field_names = {field.name for field in model._meta.get_fields()}
            if 'AcademicSession' in model_field_names:
                queryset = queryset.filter(AcademicSession=session_filter)
            elif 'session' in model_field_names:
                queryset = queryset.filter(session=session_filter)
            elif 'AllocationID' in model_field_names:
                allocation_model = model._meta.get_field('AllocationID').related_model
                if any(field.name == 'AcademicSession' for field in allocation_model._meta.get_fields()):
                    queryset = queryset.filter(AllocationID__AcademicSession=session_filter)
                else:
                    return JsonResponse({'status': 'error', 'error': 'Academic session filtering is not available for this table.'}, status=400)
            else:
                return JsonResponse({'status': 'error', 'error': 'Academic session filtering is not available for this table.'}, status=400)
        
        # Apply Date Filtering for relevant tables
        if request.GET.get('range'):
            try:
                range_key = request.GET.get('range')
                start_date_str = request.GET.get('start_date')
                end_date_str = request.GET.get('end_date')
                start_date, end_date = validate_date_range(request.user, range_key, start_date_str, end_date_str)
                
                if model.__name__ == 'Feedback_Response':
                    queryset = apply_feedback_date_filter(queryset, start_date, end_date)
                elif model.__name__ == 'Feedback_SubmissionLog':
                    if start_date and end_date:
                        queryset = queryset.filter(Timestamp__gte=start_date, Timestamp__lte=end_date)
            except PermissionError as e:
                return JsonResponse({'status': 'error', 'error': str(e)}, status=403)
            except ValueError as e:
                return JsonResponse({'status': 'error', 'error': str(e)}, status=400)
        
        # Apply Search Filters
        filters_dict = {}
        if filters_str:
            import json
            try:
                filters_dict = json.loads(filters_str)
            except Exception:
                filters_dict = {}
                
        if q_param and 'all' not in filters_dict:
            filters_dict['all'] = q_param

        # Optimize relations if foreign keys exist
        fk_fields = [f.name for f in model._meta.get_fields() if f.is_relation and f.many_to_one and f.related_model]
        if fk_fields:
            queryset = queryset.select_related(*fk_fields)

        if filters_dict:
            try:
                from django.db.models import Q
                
                for col, val in filters_dict.items():
                    val = str(val).strip()
                    if not val:
                        continue
                        
                    if col == 'all':
                        # Generic search across all fields
                        search_query = Q()
                        if 'AllocationID' in {field.name for field in model._meta.get_fields()}:
                            allocation_relation = model._meta.get_field('AllocationID').related_model
                            allocation_fields = {field.name for field in allocation_relation._meta.get_fields()}
                            if {'TeacherID', 'SubjectCode'}.issubset(allocation_fields):
                                search_query |= (
                                    Q(AllocationID__TeacherID__TeacherID__icontains=val)
                                    | Q(AllocationID__TeacherID__FullName__icontains=val)
                                    | Q(AllocationID__SubjectCode__SubjectCode__icontains=val)
                                    | Q(AllocationID__SubjectCode__SubjectName__icontains=val)
                                )
                        for field in model._meta.get_fields():
                            if field.is_relation:
                                if field.many_to_one and field.related_model:
                                    for rf in field.related_model._meta.get_fields():
                                        if hasattr(rf, 'get_internal_type') and rf.get_internal_type() in ['CharField', 'TextField', 'EmailField']:
                                            search_query |= Q(**{f"{field.name}__{rf.name}__icontains": val})
                                continue
                            
                            if not hasattr(field, 'get_internal_type'):
                                continue
                            
                            internal_type = field.get_internal_type()
                            if internal_type in ['CharField', 'TextField', 'EmailField']:
                                search_query |= Q(**{f"{field.name}__icontains": val})
                        if search_query:
                            queryset = queryset.filter(search_query)
                    else:
                        # Specific column search
                        try:
                            field = model._meta.get_field(col)
                            
                            # Handle foreign-key relation fields
                            if field.is_relation and field.many_to_one and field.related_model:
                                rel_q = Q()
                                for rf in field.related_model._meta.get_fields():
                                    if not hasattr(rf, 'get_internal_type'):
                                        continue
                                    if rf.get_internal_type() in ['CharField', 'TextField', 'EmailField']:
                                        rel_q |= Q(**{f"{field.name}__{rf.name}__icontains": val})
                                    elif rf.get_internal_type() in ['IntegerField', 'BigIntegerField', 'SmallIntegerField', 'PositiveIntegerField', 'PositiveSmallIntegerField', 'PositiveBigIntegerField', 'AutoField', 'BigAutoField', 'SmallAutoField']:
                                        try:
                                            num_val = int(float(val))
                                            rel_q |= Q(**{f"{field.name}__{rf.name}": num_val})
                                        except ValueError:
                                            pass
                                if rel_q:
                                    queryset = queryset.filter(rel_q)
                                continue

                            if not hasattr(field, 'get_internal_type'):
                                continue

                            internal_type = field.get_internal_type()

                            if internal_type in ['CharField', 'TextField', 'EmailField']:
                                queryset = queryset.filter(**{f"{field.name}__icontains": val})
                                
                            elif internal_type in ['IntegerField', 'BigIntegerField', 'SmallIntegerField', 'PositiveIntegerField', 'PositiveSmallIntegerField', 'PositiveBigIntegerField', 'AutoField', 'BigAutoField', 'SmallAutoField']:
                                try:
                                    num_val = int(float(val))
                                    queryset = queryset.filter(**{f"{field.name}": num_val})
                                except ValueError:
                                    pass
                                    
                            elif internal_type in ['FloatField', 'DecimalField']:
                                try:
                                    num_val = float(val)
                                    queryset = queryset.filter(**{f"{field.name}": num_val})
                                except ValueError:
                                    pass
                        except Exception:
                            pass
            except Exception:
                pass
        # Apply Sorting
        if sort_by:
            # Validate field exists
            field_names = [f.name for f in model._meta.get_fields()]
            if sort_by in field_names:
                if order == 'desc':
                    queryset = queryset.order_by(f'-{sort_by}')
                else:
                    queryset = queryset.order_by(sort_by)
        else:
            queryset = queryset.order_by(model._meta.pk.name)

        # Get total count after filtering
        total = queryset.count()
        
        try:
            page = max(1, int(request.GET.get('page', 1)))
            requested_page_size = int(request.GET.get('page_size', 25))
        except (TypeError, ValueError):
            return JsonResponse({'status': 'error', 'error': 'page and page_size must be positive integers.'}, status=400)
        page_size = min(100, max(1, requested_page_size))
        total_pages = (total + page_size - 1) // page_size if total else 0
        if total_pages and page > total_pages:
            page = total_pages
        start = (page - 1) * page_size
        queryset = queryset[start:start + page_size]
            
        # Get field names and metadata
        fields = []
        field_meta = {}
        model_name_lower = model.__name__.lower()
        is_user_model = 'staffuser' in model_name_lower or 'user' in model_name_lower
        
        for f in model._meta.get_fields():
            if f.many_to_many or f.one_to_many:
                continue
            
            fields.append(f.name)
            
            # Determine type
            internal_type = f.get_internal_type()
            
            # Extract metadata
            meta = {
                'type': 'text',
                'required': not f.blank and not f.null,
                'choices': [],
                'is_auto': False
            }
            
            if internal_type == 'BooleanField':
                meta['type'] = 'boolean'
            elif internal_type in ['DateField', 'DateTimeField']:
                meta['type'] = 'date'
            elif internal_type in ['IntegerField', 'BigIntegerField', 'PositiveSmallIntegerField', 'AutoField', 'BigAutoField', 'SmallAutoField']:
                meta['type'] = 'number'
                # Check for AutoField or similar auto-incrementing fields
                from django.db import models
                if isinstance(f, (models.AutoField, models.BigAutoField, models.SmallAutoField)) or getattr(f, 'auto_created', False):
                    meta['is_auto'] = True
            elif internal_type in ['FloatField', 'DecimalField']:
                meta['type'] = 'float'
                
            # Extract choices if available
            if f.choices:
                meta['type'] = 'select' 
                meta['choices'] = [{'value': c[0], 'label': str(c[1])} for c in f.choices]
            
            # Foreign key relations
            if f.is_relation and f.many_to_one and f.related_model:
                meta['is_foreign_key'] = True
                meta['related_model'] = f.related_model.__name__
                meta['related_table'] = f.related_model._meta.db_table
                meta['related_pk'] = f.related_model._meta.pk.name

            # Special field type discovery based on name
            field_name_lower = f.name.lower()
            
            if field_name_lower in ['teacherid', 'teacher_id']:
                meta['type'] = 'teacher_search'
            elif field_name_lower in ['subjectcode', 'subject_code']:
                meta['type'] = 'subject_search'
            elif field_name_lower in ['branches', 'branchs']:
                meta['type'] = 'multi-select'
                meta['choices'] = [{'value': b, 'label': b} for b in ['CSE', 'CSE(RL)', 'IT', 'CSE(DS)', 'CSE(CY)', 'CSIT', 'CSE(AIML)', 'ME', 'CE', 'EC', 'EC-ACT', 'EC-VLSI']]
            elif 'branch' in field_name_lower:
                meta['type'] = 'select'
                meta['choices'] = [{'value': b, 'label': b} for b in ['CSE', 'CSE(RL)', 'IT', 'CSE(DS)', 'CSE(CY)', 'CSIT', 'CSE(AIML)', 'ME', 'CE', 'EC', 'EC-ACT', 'EC-VLSI']]
            elif 'semester' in field_name_lower:
                meta['type'] = 'select'
                meta['choices'] = [{'value': i, 'label': f"Semester {i}"} for i in range(1, 9)]
            elif 'year' in field_name_lower:
                meta['type'] = 'select'
                meta['choices'] = [{'value': i, 'label': f"Year {i}"} for i in range(1, 5)]
            elif 'section' in field_name_lower:
                meta['type'] = 'select'
                meta['choices'] = [{'value': i, 'label': f"Section {i}"} for i in range(1, 11)]
            elif 'academicsession' in field_name_lower or field_name_lower == 'academicsession':
                meta['type'] = 'academicsession'
                meta['choices'] = []
            
            # Visibility/Form overrides for user models
            if is_user_model and f.name in ['last_login', 'is_first_login', 'is_active', 'is_superuser', 'is_staff', 'date_joined']:
                meta['is_auto'] = True
                meta['required'] = False
            
            field_meta[f.name] = meta
        
        # Convert to list of dicts
        data = []
        is_user_model = 'staffuser' in model_name_lower or 'user' in model_name_lower
        
        for obj in queryset:
            row = {}
            for field in fields:
                try:
                    # Sensitive fields handling
                    if is_user_model and field == 'password':
                        row[field] = "********"
                        continue
                        
                    value = getattr(obj, field)
                    # Convert to JSON-serializable format
                    if hasattr(value, 'isoformat'):  # datetime/date
                        value = value.isoformat()
                    elif hasattr(value, 'pk'):  # Foreign key
                        value = value.pk
                    row[field] = value
                except:
                    row[field] = None
            if model.__name__ == 'Academic_Allocation':
                row['TeacherName'] = obj.TeacherID.FullName
                row['SubjectName'] = obj.SubjectCode.SubjectName
            data.append(row)
        
        # Get primary key field
        pk_field = model._meta.pk.name
        
        return JsonResponse({
            "status": "ok",
            "model_name": model.__name__,
            "table_name": model._meta.db_table,
            "pk_field": pk_field,
            "fields": fields,
            "field_meta": field_meta,
            "data": data,
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": total_pages
        })
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)


@csrf_exempt
@require_POST
@jwt_hod_or_admin_required
def admin_add_row(request, table_name):
    """Add a new row to a table"""
    # Restricted Tables
    if table_name.lower() in ['feedback_response', 'feedback_submissionlog']:
        return JsonResponse({"status": "error", "error": "This table is read-only"}, status=403)
        
    try:
        # Find the model
        model = None
        for m in apps.get_app_config('feedback_app').get_models():
            if m._meta.db_table == table_name or m.__name__ == table_name:
                model = m
                break
        
        if not model:
            return JsonResponse({
                "status": "error",
                "error": f"table '{table_name}' not found"
            }, status=404)
        
        # Parse request body
        try:
            payload = json.loads(request.body)
        except:
            return JsonResponse({"status": "error", "error": "invalid JSON"}, status=400)

        # RBAC: Check branch ownership for HOD
        if request.user.role == 'hod':
             model_name = model.__name__
             if model_name == 'StaffUser':
                 return JsonResponse({"status": "error", "error": "HOD cannot add users"}, status=403)
             
             # Validate branch if model has one
             branch_key = None
             if model_name == 'Academic_Allocation': branch_key = 'TargetBranch'
             
             if branch_key:
                 branch_val = payload.get(branch_key)
                 if branch_val not in request.user.branches:
                     return JsonResponse({"status": "error", "error": f"You do not have permission for branch {branch_val}"}, status=403)
                     
             if model_name == 'Academic_Subject':
                 new_branches = payload.get('branches', [])
                 if isinstance(new_branches, str):
                     try:
                         new_branches = json.loads(new_branches)
                     except:
                         new_branches = []
                 for b in new_branches:
                     if b not in request.user.branches:
                         return JsonResponse({"status": "error", "error": f"You do not have permission to add subject for branch {b}"}, status=403)
            
        # Map models to serializers for better validation
        serializer_map = {
            'Academic_Subject': AcademicSubjectSerializer,
            'Faculty_Teacher': FacultyTeacherSerializer,
            'Academic_Allocation': AcademicAllocationSerializer,
            'StaffUser': StaffUserSerializer
        }
        
        serializer_class = serializer_map.get(model.__name__)
        
        if serializer_class:
            serializer = serializer_class(data=payload)
            if not serializer.is_valid():
                # Extract and format errors
                error_msgs = []
                for field, errors in serializer.errors.items():
                    error_msgs.append(f"{field}: {', '.join(errors)}")
                return JsonResponse({"status": "error", "error": "; ".join(error_msgs)}, status=400)
            
            # Use serializer data to create obj
            obj = serializer.save()
            return JsonResponse({
                "status": "ok",
                "message": "row added successfully",
                "pk": obj.pk
            })
            
        # Fallback for models without dedicated serializers
        # Create new object instance
        obj = model()
        
        # Set fields
        for field_name, value in payload.items():
            if not value:
                continue

            try:
                field = model._meta.get_field(field_name)
                
                # Handle foreign keys
                if field.is_relation and field.many_to_one:
                    related_model = field.related_model
                    try:
                        related_obj = related_model.objects.get(pk=value)
                        setattr(obj, field_name, related_obj)
                    except related_model.DoesNotExist:
                         return JsonResponse({"status": "error", "error": f"Invalid ID {value} for field {field_name}"}, status=400)
                else:
                    setattr(obj, field_name, value)
            except Exception as e:
                # Field might not exist or other error, log/ignore
                pass
        
        try:
            obj.full_clean()
            obj.save()
            return JsonResponse({
                "status": "ok",
                "message": "row added successfully",
                "pk": obj.pk
            })
        except ValidationError as e:
             return JsonResponse({"status": "error", "error": str(e.message_dict)}, status=400)
             
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)


@csrf_exempt
@require_http_methods(["PATCH"])
@jwt_hod_or_admin_required
def admin_update_row(request, table_name, row_id=None):
    """Partially update an existing row identified by its original primary key."""
    from django.db import IntegrityError

    if table_name.lower() in ['feedback_response', 'feedback_submissionlog']:
        return JsonResponse({"status": "error", "error": "This table is read-only"}, status=403)

    try:
        model = next((m for m in apps.get_app_config('feedback_app').get_models()
                      if m._meta.db_table == table_name or m.__name__ == table_name), None)
        if not model:
            return JsonResponse({"status": "error", "error": f"table '{table_name}' not found"}, status=404)
        if request.user.role == 'hod' and model.__name__ == 'StaffUser':
            return JsonResponse({"status": "error", "error": "HOD cannot modify users"}, status=403)

        original_id = request.GET.get('record_id', row_id)
        if original_id is None:
            return JsonResponse({"status": "error", "error": "record_id is required"}, status=400)
        try:
            payload = json.loads(request.body)
        except (json.JSONDecodeError, UnicodeDecodeError):
            return JsonResponse({"status": "error", "error": "invalid JSON"}, status=400)
        if not isinstance(payload, dict) or not payload:
            return JsonResponse({"status": "error", "error": "A non-empty JSON object is required"}, status=400)

        visible_qs = apply_role_filters(request.user, model.objects.all(), model)
        try:
            obj = visible_qs.get(pk=original_id)
        except (model.DoesNotExist, ValueError, TypeError):
            return JsonResponse({"status": "error", "error": "record not found or access denied"}, status=404)

        if request.user.role == 'hod' and model.__name__ == 'Academic_Allocation':
            target_branch = payload.get('TargetBranch', obj.TargetBranch)
            if target_branch not in request.user.branches:
                return JsonResponse({"status": "error", "error": f"You do not have permission for branch {target_branch}"}, status=403)
        if request.user.role == 'hod' and model.__name__ == 'Academic_Subject' and 'branches' in payload:
            new_branches = payload['branches']
            if isinstance(new_branches, str):
                try:
                    new_branches = json.loads(new_branches)
                except json.JSONDecodeError:
                    return JsonResponse({"status": "error", "error": "branches must be a JSON list"}, status=400)
            old_branches = set(obj.branches if isinstance(obj.branches, list) else [])
            new_branches = set(new_branches if isinstance(new_branches, list) else [])
            if not (old_branches ^ new_branches).issubset(set(request.user.branches)):
                return JsonResponse({"status": "error", "error": "You do not have permission to change one or more subject branches"}, status=403)

        if model.__name__ == 'StaffUser' and obj.pk == request.user.pk and 'is_active' in payload:
            if payload['is_active'] is False or str(payload['is_active']).lower() in ['false', '0']:
                return JsonResponse({"status": "error", "error": "You cannot deactivate your own account."}, status=400)

        serializer_map = {
            'Academic_Subject': AcademicSubjectSerializer,
            'Faculty_Teacher': FacultyTeacherSerializer,
            'Academic_Allocation': AcademicAllocationSerializer,
            'StaffUser': StaffUserSerializer,
        }
        serializer_class = serializer_map.get(model.__name__)
        changes = {}
        if serializer_class:
            serializer = serializer_class(obj, data=payload, partial=True, context={'request': request})
            if not serializer.is_valid():
                errors = '; '.join(f"{field}: {', '.join(map(str, errors))}" for field, errors in serializer.errors.items())
                return JsonResponse({"status": "error", "error": errors, "errors": serializer.errors}, status=400)
            changes = dict(serializer.validated_data)
        else:
            for name, value in payload.items():
                try:
                    field = model._meta.get_field(name)
                except Exception:
                    return JsonResponse({"status": "error", "error": f"Unknown field: {name}"}, status=400)
                if field.primary_key or getattr(field, 'auto_created', False):
                    return JsonResponse({"status": "error", "error": f"Field {name} cannot be changed"}, status=400)
                try:
                    if field.is_relation and field.many_to_one:
                        related = field.related_model.objects.get(pk=value)
                        changes[name] = related
                    else:
                        changes[name] = field.to_python(value)
                except (ValueError, TypeError, ValidationError, field.related_model.DoesNotExist if field.is_relation else ValueError) as exc:
                    return JsonResponse({"status": "error", "error": f"Invalid value for {name}: {exc}"}, status=400)

        pk_field = model._meta.pk.name
        requested_pk = changes.pop(pk_field, None)
        new_pk = str(requested_pk) if requested_pk is not None else str(obj.pk)
        old_pk = str(obj.pk)
        if new_pk != old_pk and model.__name__ not in ('Faculty_Teacher', 'Academic_Subject'):
            return JsonResponse({"status": "error", "error": f"Primary key {pk_field} is immutable"}, status=400)

        with transaction.atomic():
            # Serialize concurrent edits/deletes of the same row. The original PK
            # remains the lookup key even when the submitted payload changes it.
            locked_obj = model.objects.select_for_update().filter(pk=old_pk).first()
            if locked_obj is None:
                return JsonResponse({"status": "error", "error": "record not found"}, status=404)
            obj = locked_obj
            if serializer_class:
                serializer.instance = obj
            if new_pk != old_pk:
                if model.objects.filter(pk=new_pk).exists():
                    return JsonResponse({"status": "error", "error": f"{pk_field} already exists", "field": pk_field}, status=409)
                # These legacy unmanaged tables use business keys as PKs. Their only
                # dependent FK is Academic_Allocation; defer constraints so both sides
                # of the relationship move atomically without deleting/recreating rows.
                with connections['default'].cursor() as cursor:
                    cursor.execute('SET CONSTRAINTS ALL DEFERRED')
                if model.__name__ == 'Faculty_Teacher':
                    Academic_Allocation.objects.filter(TeacherID_id=old_pk).update(TeacherID_id=new_pk)
                else:
                    Academic_Allocation.objects.filter(SubjectCode_id=old_pk).update(SubjectCode_id=new_pk)
            if new_pk != old_pk:
                changes[pk_field] = new_pk
                updated = model.objects.filter(pk=old_pk).update(**changes)
                if not updated:
                    return JsonResponse({"status": "error", "error": "record not found"}, status=404)
                obj.pk = new_pk
            elif serializer_class:
                serializer.save()
            else:
                for name, value in changes.items():
                    setattr(obj, name, value)
                obj.save()

        return JsonResponse({"status": "ok", "message": "row updated successfully", "pk": obj.pk})
    except IntegrityError as exc:
        return JsonResponse({"status": "error", "error": "The update conflicts with an existing value or relationship."}, status=409)
    except ValidationError as exc:
        return JsonResponse({"status": "error", "error": getattr(exc, 'message_dict', exc.messages)}, status=400)
    except Exception as exc:
        return JsonResponse({"status": "error", "error": str(exc)}, status=500)


@csrf_exempt
@require_http_methods(["DELETE"])
@jwt_hod_or_admin_required
def admin_delete_row(request, table_name, row_id=None):
    """Delete a row from a table"""
    # Restricted Tables: only admin may delete feedback records (HOD cannot)
    if table_name.lower() in ['feedback_response', 'feedback_submissionlog'] and getattr(request.user, 'role', None) != 'admin':
        return JsonResponse({"status": "error", "error": "Only admin can delete feedback records"}, status=403)

    try:
        # Find the model
        model = None
        for m in apps.get_app_config('feedback_app').get_models():
            if m._meta.db_table == table_name or m.__name__ == table_name:
                model = m
                break
        
        if not model:
            return JsonResponse({
                "status": "error",
                "error": f"table '{table_name}' not found"
            }, status=404)

        row_id = request.GET.get('record_id', row_id)
        if row_id is None:
            return JsonResponse({"status": "error", "error": "record_id is required"}, status=400)

        # Security: Prevent logged-in user from deleting their own account
        if model.__name__ == 'StaffUser':
            user_pk = getattr(request.user, 'pk', None)
            user_id = getattr(request.user, 'id', None)
            user_username = getattr(request.user, 'username', '')
            if str(row_id) in [str(user_pk), str(user_id), str(user_username)]:
                return JsonResponse({"status": "error", "error": "You cannot delete your own account."}, status=400)
        
        # Get and delete the object
        try:
            # Re-apply role filters to ensure they can't delete what they can't see
            visible_qs = apply_role_filters(request.user, model.objects.all(), model)
            obj = visible_qs.get(pk=row_id)

            if request.user.role == 'hod' and model.__name__ == 'Academic_Subject':
                old_branches = obj.branches if isinstance(obj.branches, list) else []
                for b in old_branches:
                    if b not in request.user.branches:
                        return JsonResponse({"status": "error", "error": f"You do not have permission to delete a subject used by branch {b}"}, status=403)

            if model.__name__ == 'StaffUser' and obj.pk == request.user.pk:
                return JsonResponse({"status": "error", "error": "You cannot delete your own account."}, status=400)

            obj.delete()
            
            return JsonResponse({
                "status": "ok",
                "message": "row deleted successfully"
            })
        except model.DoesNotExist:
            return JsonResponse({
                "status": "error",
                "error": f"row with id {row_id} not found or access denied"
            }, status=404)
    except Exception as e:
        return JsonResponse({
            "status": "error",
            "error": str(e)
        }, status=500)
@csrf_exempt
@jwt_hod_or_admin_required
def admin_get_token(request):
    """Fetch the current global student access token"""
    return JsonResponse({
        'status': 'ok',
        'token': CURRENT_ACCESS_TOKEN
    })

@csrf_exempt
@require_http_methods(["PATCH"])
@jwt_hod_or_admin_required
def admin_update_token(request):
    """Update the global student access token"""
    global CURRENT_ACCESS_TOKEN
    try:
        payload = json.loads(request.body)
        new_token = payload.get('token')
        if not new_token:
            return JsonResponse({'status': 'error', 'error': 'token is required'}, status=400)
        
        CURRENT_ACCESS_TOKEN = new_token
        return JsonResponse({
            'status': 'ok',
            'message': 'access token updated successfully',
            'token': CURRENT_ACCESS_TOKEN
        })
    except Exception as e:
        return JsonResponse({'status': 'error', 'error': str(e)}, status=500)

MIN_RESPONSES = 5  # Minimum feedbacks required for reliable categorization

def _trimmed_mean(values, trim_ratio=0.1):
    """
    Dynamic trimmed mean — removes top & bottom trim_ratio% of values.
    Much more stable for large datasets than removing exactly 1 min/max.
    """
    if not values:
        return 0.0
    n = len(values)
    if n < 5:
        return sum(values) / n
    values = sorted(values)
    k = int(n * trim_ratio)
    trimmed = values[k:n - k] if n - 2 * k > 0 else values
    return sum(trimmed) / len(trimmed)

def _std_dev(values):
    """Calculate standard deviation for confidence scoring."""
    if len(values) < 2:
        return 0.0
    mean = sum(values) / len(values)
    variance = sum((x - mean) ** 2 for x in values) / len(values)
    return variance ** 0.5


def _add_score_count(counts, value):
    """Add an integer rating to a compact frequency map instead of a list."""
    score = float(value)
    counts[score] = counts.get(score, 0) + 1


def _trimmed_mean_from_counts(counts, trim_ratio=0.1):
    """Match _trimmed_mean while storing only distinct score frequencies."""
    total = sum(counts.values())
    if not total:
        return 0.0

    trimmed_each_side = int(total * trim_ratio)
    retained = dict(counts)
    remaining = trimmed_each_side
    for score in sorted(retained):
        remove = min(retained[score], remaining)
        retained[score] -= remove
        remaining -= remove
        if not remaining:
            break

    remaining = trimmed_each_side
    for score in sorted(retained, reverse=True):
        remove = min(retained[score], remaining)
        retained[score] -= remove
        remaining -= remove
        if not remaining:
            break

    kept_count = sum(retained.values())
    if not kept_count:
        return sum(score * count for score, count in counts.items()) / total
    return sum(score * count for score, count in retained.items()) / kept_count


def _std_dev_from_counts(counts):
    """Population standard deviation equivalent to _std_dev for score lists."""
    total = sum(counts.values())
    if total < 2:
        return 0.0
    mean = sum(score * count for score, count in counts.items()) / total
    variance = sum((score - mean) ** 2 * count for score, count in counts.items()) / total
    return variance ** 0.5

def _get_category(avg, response_count, std):
    """
    Category assignment using average + standard deviation + minimum responses.
    High std_dev with borderline-Excellent avg gets downgraded to Good
    (prevents fake Excellent from inconsistent ratings).
    """
    if response_count < MIN_RESPONSES:
        return "Insufficient Data"
    if avg >= 4.0:
        if std <= 1.0:
            return "Excellent"
        else:
            return "Good"  # unstable feedback -> downgrade
    elif avg >= 2.5:
        return "Good"
    else:
        return "Need Improvement"


def _get_category_explanation(avg, response_count, std, category):
    """Provide a clear, user-friendly explanation of the teacher's rating."""

    if category == "Insufficient Data":
        return (
            f"This report has {response_count} feedback responses. "
            f"At least {MIN_RESPONSES} responses are needed to provide "
            "a reliable performance rating."
        )

    if category == "Excellent":
        return (
            "Excellent performance! The average rating is 4.0 or above, "
            "and student feedback is highly consistent, with a standard "
            "deviation of 1.0 or less."
        )

    if category == "Good" and avg >= 4.0:
        return (
            "The average rating is 4.0 or above, showing strong performance. "
            "However, student feedback varies considerably, with a standard "
            "deviation above 1.0. Greater consistency in student experiences "
            "would help achieve an Excellent rating."
        )

    if category == "Good":
        return (
            "The average rating is 2.5 or above, indicating good performance. "
            "However, there is still room to improve and reach the Excellent "
            "rating level of 4.0."
        )

    if category == "Need Improvement":
        return (
            "The average rating is below 2.5, indicating that improvement "
            "is needed. Focusing on teaching effectiveness, student engagement, "
            "and addressing student concerns can help improve performance."
        )

    return (
        "The rating reflects the overall evaluation of student feedback "
        "and the consistency of their responses."
    )

@csrf_exempt
@require_GET
@jwt_hod_or_admin_required
def admin_teacher_report(request):
    """
    Production-grade teacher performance analytics pipeline:
    1. Fetch raw feedback per teacher
    2. Normalize per-response to 0-1 scale (reduces personal bias)
    3. Apply weighted scoring (teaching clarity > punctuality)
    4. Dynamic trimmed mean (remove top/bottom 10%)
    5. Standard deviation used in category decision
    6. Confidence factor penalizes small sample sizes
    7. Minimum response count gate
    """
    try:
        # Base queryset for feedback responses
        feedback_qs = Feedback_Response.objects.all()
        
        # Apply Role Filtering
        feedback_qs = apply_role_filters(request.user, feedback_qs, Feedback_Response)
        
        academic_session = request.GET.get('session', '').strip()
        range_key = None
        start_date = end_date = None
        if academic_session and academic_session.lower() != 'all':
            try:
                academic_session = normalize_academic_session(academic_session)
            except ValueError as e:
                return JsonResponse({'status': 'error', 'error': str(e)}, status=400)
            feedback_qs = feedback_qs.filter(AllocationID__AcademicSession=academic_session)
        else:
            # Analytics accepts exactly one active filter. A selected session
            # (or All Sessions) takes precedence over any stray date parameters.
            academic_session = 'all' if academic_session.lower() == 'all' else ''
            try:
                range_key = request.GET.get('range', 'last_6_months')
                if range_key:
                    start_date_str = request.GET.get('start_date')
                    end_date_str = request.GET.get('end_date')
                    start_date, end_date = validate_date_range(request.user, range_key, start_date_str, end_date_str)
                    feedback_qs = apply_feedback_date_filter(feedback_qs, start_date, end_date)
            except PermissionError as e:
                return JsonResponse({'status': 'error', 'error': str(e)}, status=403)
            except ValueError as e:
                return JsonResponse({'status': 'error', 'error': str(e)}, status=400)
        
        q_fields = ['Q1_Rating', 'Q2_Rating', 'Q3_Rating', 'Q4_Rating', 'Q5_Rating',
                    'Q6_Rating', 'Q7_Rating', 'Q8_Rating', 'Q9_Rating', 'Q10_Rating']

        # Stream each response once and group metrics in memory. This replaces
        # the previous per-teacher query loop while retaining the exact trimmed
        # means and standard-deviation classification logic.
        global_question_scores = {f'q{i+1}': {} for i in range(10)}
        teacher_metrics = {}
        feedback_rows = feedback_qs.values_list(
            'AllocationID__TeacherID__TeacherID',
            'AllocationID__TeacherID__FullName',
            'AllocationID__SubjectCode__SubjectCode',
            'AllocationID__SubjectCode__SubjectName',
            'AllocationID_id',
            *q_fields,
        ).iterator(chunk_size=2000)

        allocation_response_counts = {}
        for row in feedback_rows:
            teacher_id, full_name, subject_code, subject_name = row[:4]
            allocation_id = row[4]
            allocation_response_counts[allocation_id] = allocation_response_counts.get(allocation_id, 0) + 1
            teacher = teacher_metrics.setdefault(teacher_id, {
                'full_name': full_name,
                'response_count': 0,
                'per_question_scores': {f'q{i+1}': {} for i in range(10)},
                'raw_score_counts': {},
                'subject_groups': {},
            })
            teacher['response_count'] += 1
            subject = teacher['subject_groups'].setdefault(subject_code, {
                'subject_code': subject_code,
                'subject_name': subject_name,
                'per_question_scores': {f'q{i+1}': {} for i in range(10)},
                'raw_score_counts': {},
                'response_count': 0,
            })
            subject['response_count'] += 1

            for i, val in enumerate(row[5:]):
                if val is not None:
                    score = float(val)
                    qkey = f'q{i+1}'
                    _add_score_count(global_question_scores[qkey], score)
                    _add_score_count(teacher['per_question_scores'][qkey], score)
                    _add_score_count(teacher['raw_score_counts'], score)
                    _add_score_count(subject['per_question_scores'][qkey], score)
                    _add_score_count(subject['raw_score_counts'], score)
                    
        global_question_stats = {}
        for qkey, score_counts in global_question_scores.items():
            if score_counts:
                 g_mean = round(_trimmed_mean_from_counts(score_counts), 2)
                 g_std = round(_std_dev_from_counts(score_counts), 2)
            else:
                 g_mean = 0.0
                 g_std = 0.0
            global_question_stats[qkey] = {
                 'mean': g_mean,
                 'std': g_std,
                 'threshold': round(g_mean - g_std, 2)
            }

        report_data = []
        # Keep assignments in the same role scope as feedback so HODs only see
        # teachers and subjects allocated in their authorized branches. Session
        # reports use allocations from that session; date-period reports use the
        # teacher's allocated subjects as the comparison universe.
        allocation_qs = apply_role_filters(
            request.user,
            Academic_Allocation.objects.select_related('SubjectCode', 'TeacherID'),
            Academic_Allocation,
        )
        if academic_session and academic_session != 'all':
            allocation_qs = allocation_qs.filter(AcademicSession=academic_session)
        assigned_allocations = {}
        teacher_profiles = {}
        for allocation in allocation_qs.iterator(chunk_size=500):
            teacher_id = allocation.TeacherID_id
            teacher_profiles[teacher_id] = {
                'teacher_id': teacher_id,
                'full_name': allocation.TeacherID.FullName,
            }
            subject = allocation.SubjectCode
            assigned_allocations.setdefault(teacher_id, []).append({
                'allocation_id': allocation.AllocationID,
                'subject_code': subject.SubjectCode,
                'subject_name': subject.SubjectName,
                'branch': allocation.TargetBranch,
                'year': allocation.Target_Year,
                'semester': allocation.Target_Semester,
                'section': allocation.Target_Section,
                'academic_session': allocation.AcademicSession,
                'teacher_id': teacher_id,
                'teacher_name': allocation.TeacherID.FullName,
                'response_count': allocation_response_counts.get(allocation.AllocationID, 0),
            })
        for teacher_id, profile in teacher_profiles.items():
            teacher_metrics.setdefault(teacher_id, {
                'full_name': profile['full_name'],
                'response_count': 0,
                'per_question_scores': {f'q{i+1}': {} for i in range(10)},
                'raw_score_counts': {},
                'subject_groups': {},
            })

        summary = {
            'excellent': 0,
            'good': 0,
            'needs_improvement': 0,
            'insufficient_data': 0,
            'total_teachers': 0,
            'global_question_stats': global_question_stats
        }

        for tid, group in teacher_metrics.items():
            fname = group['full_name']
            rcount = group['response_count']
            per_question_scores = group['per_question_scores']
            raw_score_counts = group['raw_score_counts']
            subject_groups = group['subject_groups']

            if not raw_score_counts:
                no_feedback_subjects = sorted(
                    (item for item in assigned_allocations.get(tid, []) if item['response_count'] == 0),
                    key=lambda item: (item['subject_name'].lower(), item['subject_code'], item['branch'], item['year'], item['semester'], item['section'], item['allocation_id']),
                )
                report_data.append({
                    'teacher_id': tid,
                    'full_name': fname,
                    'average_rating': None,
                    'response_count': 0,
                    'category': 'No Feedback',
                    'std_deviation': None,
                    'rating_consistency': 'Unavailable',
                    'consistency_threshold': None,
                    'minimum_responses': MIN_RESPONSES,
                    'category_explanation': 'No feedback responses were received for this teacher during the selected reporting period.',
                    'question_stats': {},
                    'subject_performance': [],
                    'subjects_with_insufficient_feedback': [],
                    'subjects_without_feedback': no_feedback_subjects,
                    'subjects_with_feedback_count': 0,
                    'subjects_with_insufficient_feedback_count': 0,
                    'subjects_without_feedback_count': len({item['subject_code'] for item in no_feedback_subjects}),
                    'pending_allocations_count': len(no_feedback_subjects),
                })
                continue

            # Trimmed mean for overall rating
            overall_avg = _trimmed_mean_from_counts(raw_score_counts)

            # Clamp to valid range
            overall_avg = max(0.0, min(5.0, overall_avg))

            # Trimmed mean for each individual question (unweighted, for radar chart)
            question_stats = {}
            for qkey, score_counts in per_question_scores.items():
                question_stats[qkey] = round(_trimmed_mean_from_counts(score_counts), 2)

            # Standard deviation on raw scores (measures rating consistency)
            std = round(_std_dev_from_counts(raw_score_counts), 2)

            # Confidence factor: penalizes small samples (scales linearly up to 20 responses)
            confidence_factor = min(1.0, rcount / 20.0)
            confidence_adjusted_avg = overall_avg * confidence_factor

            # Categorize using std_dev-aware logic
            category = _get_category(overall_avg, rcount, std)
            category_explanation = _get_category_explanation(
                overall_avg, rcount, std, category
            )

            subject_performance = []
            subjects_with_insufficient_feedback = []
            for subject in subject_groups.values():
                subject_raw_score_counts = subject['raw_score_counts']
                subject_count = subject['response_count']
                subject_avg = _trimmed_mean_from_counts(subject_raw_score_counts) if subject_raw_score_counts else 0.0
                subject_avg = max(0.0, min(5.0, subject_avg))
                if subject_count < MIN_RESPONSES:
                    subjects_with_insufficient_feedback.append({
                        'subject_code': subject['subject_code'],
                        'subject_name': subject['subject_name'],
                        'response_count': subject_count,
                        'minimum_responses': MIN_RESPONSES,
                    })
                    continue
                subject_std = round(_std_dev_from_counts(subject_raw_score_counts), 2)
                subject_category = _get_category(subject_avg, subject_count, subject_std)
                subject_question_stats = {
                    qkey: round(_trimmed_mean_from_counts(score_counts), 2) if score_counts else 0.0
                    for qkey, score_counts in subject['per_question_scores'].items()
                }
                subject_performance.append({
                    'subject_code': subject['subject_code'],
                    'subject_name': subject['subject_name'],
                    'average_rating': round(subject_avg, 2),
                    'response_count': subject_count,
                    'std_deviation': subject_std if subject_count else None,
                    'rating_consistency': ('High' if subject_std <= 1.0 else 'Low') if subject_count else 'Unavailable',
                    'consistency_threshold': 1.0,
                    'minimum_responses': MIN_RESPONSES,
                    'category': subject_category,
                    'category_explanation': _get_category_explanation(
                        subject_avg, subject_count, subject_std, subject_category
                    ),
                    'question_stats': subject_question_stats if subject_count else {},
                })
            subject_performance.sort(key=lambda item: (item['subject_name'].lower(), item['subject_code']))
            subjects_with_insufficient_feedback.sort(key=lambda item: (item['subject_name'].lower(), item['subject_code']))
            subjects_without_feedback = sorted(
                (item for item in assigned_allocations.get(tid, []) if item['response_count'] == 0),
                key=lambda item: (item['subject_name'].lower(), item['subject_code'], item['branch'], item['year'], item['semester'], item['section'], item['allocation_id']),
            )
            
            if category == "Excellent":
                summary['excellent'] += 1
            elif category == "Good":
                summary['good'] += 1
            elif category == "Need Improvement":
                summary['needs_improvement'] += 1
            elif category == "Insufficient Data":
                summary['insufficient_data'] += 1
            
            summary['total_teachers'] += 1
            
            report_data.append({
                'teacher_id': tid,
                'full_name': fname,
                'average_rating': round(overall_avg, 2),
                'response_count': rcount,
                'category': category,
                'std_deviation': std,
                'rating_consistency': 'High' if std <= 1.0 else 'Low',
                'consistency_threshold': 1.0,
                'minimum_responses': MIN_RESPONSES,
                'category_explanation': category_explanation,
                'question_stats': question_stats,
                'subject_performance': subject_performance,
                'subjects_with_insufficient_feedback': subjects_with_insufficient_feedback,
                'subjects_without_feedback': subjects_without_feedback,
                'subjects_with_feedback_count': len(subject_performance) + len(subjects_with_insufficient_feedback),
                'subjects_with_insufficient_feedback_count': len(subjects_with_insufficient_feedback),
                'subjects_without_feedback_count': len({item['subject_code'] for item in subjects_without_feedback}),
                'pending_allocations_count': len(subjects_without_feedback),
            })
            
        # Sort report_data by average_rating descending
        report_data.sort(
            key=lambda item: (item['average_rating'] is not None, item['average_rating'] or 0),
            reverse=True,
        )

        return JsonResponse({
            'status': 'ok',
            'date_range': ({
                'start_date': start_date.isoformat() if start_date else None,
                'end_date': end_date.isoformat() if end_date else None,
                'range_key': range_key
            } if range_key else None),
            'academic_session': academic_session or None,
            'allowed_ranges': get_allowed_ranges(getattr(request.user, 'role', 'hod')),
            'summary': summary,
            'data': report_data
        })
    except Exception as e:
        return JsonResponse({'status': 'error', 'error': str(e)}, status=500)
@require_GET
@jwt_hod_or_admin_required
def admin_date_ranges(request):
    """Return allowed date ranges for the current user's role"""
    user_role = getattr(request.user, 'role', 'hod')
    allowed = get_allowed_ranges(user_role)
    return JsonResponse({
        'status': 'ok',
        'allowed_ranges': allowed,
        'default_range': 'last_6_months'
    })


@require_GET
@jwt_hod_or_admin_required
def admin_list_academic_sessions(request):
    """Return the canonical sessions visible to this Admin or HOD."""
    allocations = apply_role_filters(
        request.user,
        Academic_Allocation.objects.all(),
        Academic_Allocation,
    )
    raw_sessions = set(allocations.values_list('AcademicSession', flat=True).distinct())

    grants = AccessGrant.objects.all()
    if getattr(request.user, 'role', None) == 'hod':
        grants = grants.filter(branch__in=get_user_branches(request.user))
    raw_sessions.update(grants.values_list('session', flat=True).distinct())

    sessions = set()
    for value in raw_sessions:
        try:
            sessions.add(normalize_academic_session(value))
        except ValueError:
            continue

    ordered_sessions = sorted(
        sessions,
        key=lambda item: (int(item.split()[1]), 1 if item.startswith('Jul-Dec') else 0),
        reverse=True,
    )
    return JsonResponse({
        'status': 'ok',
        'sessions': ordered_sessions,
        'default_session': ordered_sessions[0] if ordered_sessions else None,
    })

@csrf_exempt
@require_POST
@jwt_hod_or_admin_required
def admin_generate_access_grant(request):
    """Generate a persistent, secure AccessGrant and return an opaque signed link token"""
    try:
        payload = json.loads(request.body)
        try:
            session = normalize_academic_session(payload.get('session', ''))
        except ValueError as exc:
            return JsonResponse({"status": "error", "error": str(exc)}, status=400)
        branch = str(payload.get('branch', '')).strip()
        year = payload.get('year')
        semester = payload.get('semester')
        section = payload.get('section')
        max_responses = int(payload.get('max_responses', 100))
        duration_minutes = int(payload.get('duration_minutes', 15))

        if not all([session, branch, year is not None, semester is not None, section is not None]):
            return JsonResponse({"status": "error", "error": "Missing required class parameters"}, status=400)

        # Enforce HOD branch permission
        user_role = getattr(request.user, 'role', 'admin')
        if user_role == 'hod':
            allowed_branches = get_user_branches(request.user)
            if branch not in allowed_branches:
                return JsonResponse({"status": "error", "error": f"Access denied for branch '{branch}'."}, status=403)

        eligible_allocations = apply_role_filters(
            request.user,
            Academic_Allocation.objects.filter(
                AcademicSession=session,
                TargetBranch__iexact=branch,
                Target_Year=int(year),
                Target_Semester=int(semester),
                Target_Section=int(section),
            ),
            Academic_Allocation,
        )
        eligible_teacher_count = eligible_allocations.values('TeacherID_id').distinct().count()
        eligible_subject_count = eligible_allocations.values('SubjectCode_id').distinct().count()
        if not eligible_teacher_count:
            return JsonResponse({
                "status": "error",
                "error": f"No teacher allocations match {session} for this branch, year, semester, and section. Review the saved allocations before generating a link."
            }, status=400)

        grant = AccessGrant.objects.create(
            session=session,
            branch=branch,
            year=int(year),
            semester=int(semester),
            section=int(section),
            created_by=request.user,
            expires_at=timezone.now() + timedelta(minutes=duration_minutes),
            max_responses=max_responses
        )

        opaque_access = create_opaque_access_token(grant)

        return JsonResponse({
            "status": "ok",
            "access": opaque_access,
            "grant_token": grant.grant_token,
            "created_at": format_iso_ist(grant.created_at),
            "expires_at": format_iso_ist(grant.expires_at),
            "max_responses": grant.max_responses,
            "eligible_teacher_count": eligible_teacher_count,
            "eligible_subject_count": eligible_subject_count,
            "session": grant.session,
            "branch": grant.branch,
            "year": grant.year,
            "semester": grant.semester,
            "section": grant.section
        })
    except Exception as e:
        return JsonResponse({"status": "error", "error": str(e)}, status=500)


@require_GET
def resolve_feedback_access(request):
    """
    Public resolver endpoint for students with an opaque access token.
    Validates token signature, DB record, expiration, and active status.
    """
    access_token_str = request.GET.get('access')
    grant, err_msg, status_code = resolve_grant_from_access_token(access_token_str)
    if not grant:
        return JsonResponse({"status": "error", "error": err_msg}, status=status_code)

    return JsonResponse({
        "status": "ok",
        "session": grant.session,
        "branch": grant.branch,
        "year": grant.year,
        "semester": grant.semester,
        "section": grant.section,
        "expires_at": format_iso_ist(grant.expires_at),
        "max_responses": grant.max_responses,
        "response_count": grant.response_count
    })


@require_GET
@jwt_hod_or_admin_required
def admin_list_access_grants(request):
    """Return a filtered page of grants within the user's allowed branches."""
    try:
        user_role = getattr(request.user, 'role', 'admin')
        
        queryset = AccessGrant.objects.all().select_related('created_by').order_by('-created_at')
        if user_role == 'hod':
            user_branches = get_user_branches(request.user)
            queryset = queryset.filter(branch__in=user_branches)

        session_filter = request.GET.get('session', '').strip()
        if session_filter:
            try:
                session_filter = normalize_academic_session(session_filter)
            except ValueError as exc:
                return JsonResponse({'status': 'error', 'error': str(exc)}, status=400)
            queryset = queryset.filter(session=session_filter)

        search = request.GET.get('q', '').strip()
        if search:
            from django.db.models import Q
            search_query = Q(branch__icontains=search) | Q(session__icontains=search)
            try:
                number = int(search)
                search_query |= Q(year=number) | Q(semester=number) | Q(section=number)
            except ValueError:
                pass
            queryset = queryset.filter(search_query)

        now = timezone.now()
        live_count = queryset.filter(is_active=True, expires_at__gt=now).count()
        total_before_status = queryset.count()
        status_filter = request.GET.get('status', 'all').lower()
        if status_filter == 'active':
            queryset = queryset.filter(is_active=True, expires_at__gt=now)
        elif status_filter == 'expired':
            from django.db.models import Q
            queryset = queryset.filter(Q(is_active=False) | Q(expires_at__lte=now))

        try:
            page = max(1, int(request.GET.get('page', 1)))
            requested_page_size = int(request.GET.get('page_size', 20))
        except (TypeError, ValueError):
            return JsonResponse({'status': 'error', 'error': 'page and page_size must be positive integers.'}, status=400)
        page_size = min(100, max(1, requested_page_size))
        total = queryset.count()
        total_pages = (total + page_size - 1) // page_size if total else 0
        if total_pages and page > total_pages:
            page = total_pages
        start = (page - 1) * page_size
        
        grants = []
        for g in queryset[start:start + page_size]:
            grants.append({
                'id': g.id,
                'grant_token': g.grant_token,
                'access': create_opaque_access_token(g),
                'session': g.session,
                'branch': g.branch,
                'year': g.year,
                'semester': g.semester,
                'section': g.section,
                'created_at': format_iso_ist(g.created_at),
                'expires_at': format_iso_ist(g.expires_at),
                'is_active': g.is_active,
                'is_expired': g.is_expired(),
                'max_responses': g.max_responses,
                'response_count': g.response_count,
                'created_by': g.created_by.username if g.created_by else 'Admin'
            })
            
        return JsonResponse({
            'status': 'ok',
            'grants': grants,
            'total': total,
            'page': page,
            'page_size': page_size,
            'total_pages': total_pages,
            'status_counts': {
                'all': total_before_status,
                'active': live_count,
                'expired': total_before_status - live_count,
            },
        })
    except Exception as e:
        return JsonResponse({'status': 'error', 'error': str(e)}, status=500)


@csrf_exempt
@require_http_methods(["PATCH"])
@jwt_hod_or_admin_required
def admin_toggle_access_grant(request, grant_id):
    """Toggle active status of an Access Grant"""
    try:
        user_role = getattr(request.user, 'role', 'admin')
        
        try:
            grant = AccessGrant.objects.get(pk=grant_id)
        except AccessGrant.DoesNotExist:
            return JsonResponse({'status': 'error', 'error': 'Access grant not found'}, status=404)
            
        if user_role == 'hod':
            user_branches = get_user_branches(request.user)
            if grant.branch not in user_branches:
                return JsonResponse({'status': 'error', 'error': 'Access denied for this branch'}, status=403)
            
        payload = {}
        if request.body:
            try:
                payload = json.loads(request.body)
            except Exception:
                pass
                
        if 'is_active' in payload:
            grant.is_active = bool(payload['is_active'])
        else:
            grant.is_active = not grant.is_active
            
        grant.save(update_fields=['is_active'])
        
        return JsonResponse({
            'status': 'ok',
            'message': 'Grant status updated',
            'is_active': grant.is_active
        })
    except Exception as e:
        return JsonResponse({'status': 'error', 'error': str(e)}, status=500)


@csrf_exempt
@require_http_methods(["DELETE"])
@jwt_hod_or_admin_required
def admin_delete_access_grant(request, grant_id):
    """Delete an Access Grant record"""
    try:
        user_role = getattr(request.user, 'role', 'admin')
        
        try:
            grant = AccessGrant.objects.get(pk=grant_id)
        except AccessGrant.DoesNotExist:
            return JsonResponse({'status': 'error', 'error': 'Access grant not found'}, status=404)
            
        if user_role == 'hod':
            user_branches = get_user_branches(request.user)
            if grant.branch not in user_branches:
                return JsonResponse({'status': 'error', 'error': 'Access denied for this branch'}, status=403)
            
        grant.delete()
        return JsonResponse({'status': 'ok', 'message': 'Access grant deleted successfully'})
    except Exception as e:
        return JsonResponse({'status': 'error', 'error': str(e)}, status=500)


@csrf_exempt
@require_POST
@jwt_hod_or_admin_required
def admin_generate_signature(request):
    """Legacy generator: redirected to admin_generate_access_grant for full backward compatibility"""
    return admin_generate_access_grant(request)


@require_http_methods(["PATCH"])
def admin_first_login_change_password(request):
    """Allows Admin/HOD to change their password on first login."""
    auth_header = request.headers.get('Authorization')
    if not auth_header:
        return JsonResponse({'status': 'error', 'error': 'authentication required'}, status=401)
    
    token_str = auth_header.split(' ')[1] if ' ' in auth_header else auth_header
    
    try:
        from rest_framework_simplejwt.authentication import JWTAuthentication
        authenticator = JWTAuthentication()
        validated_token = authenticator.get_validated_token(token_str)
        user = authenticator.get_user(validated_token)
        
        if not user or not user.is_active or user.role not in ['admin', 'hod']:
            return JsonResponse({'status': 'error', 'error': 'invalid user'}, status=401)
            
        if not getattr(user, 'is_first_login', False):
            return JsonResponse({'status': 'error', 'error': 'not first login'}, status=400)
            
        payload = json.loads(request.body)
        new_password = payload.get('new_password')
        confirm_password = payload.get('confirm_password')
        
        if not new_password or not confirm_password:
            return JsonResponse({'status': 'error', 'error': 'missing passwords'}, status=400)
            
        if new_password != confirm_password:
            return JsonResponse({'status': 'error', 'error': 'passwords do not match'}, status=400)
            
        if len(new_password) < 6:
            return JsonResponse({'status': 'error', 'error': 'password too short (min 6 chars)'}, status=400)
            
        user.set_password(new_password)
        user.is_first_login = False
        user.save()
        
        return JsonResponse({'status': 'ok', 'message': 'password updated successfully'})
        
    except Exception as e:
        return JsonResponse({'status': 'error', 'error': str(e)}, status=400)
