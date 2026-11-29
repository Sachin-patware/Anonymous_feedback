from django.db import models
from django.core.validators import MinValueValidator
from django.core.exceptions import ValidationError
from feedback_app.academic_sessions import normalize_academic_session

class Academic_Allocation(models.Model):
    AllocationID = models.AutoField(primary_key=True)
    TeacherID = models.ForeignKey(
        "feedback_app.Faculty_Teacher",
        db_column="TeacherID",
        on_delete=models.CASCADE,
    )
    SubjectCode = models.ForeignKey(
        "feedback_app.Academic_Subject",
        db_column="SubjectCode",
        on_delete=models.CASCADE,
    )
    TargetBranch = models.CharField(max_length=50)
    Target_Year = models.PositiveSmallIntegerField(validators=[MinValueValidator(1)])
    Target_Semester = models.PositiveSmallIntegerField(validators=[MinValueValidator(1)])
    Target_Section = models.PositiveSmallIntegerField(validators=[MinValueValidator(1)])
    AcademicSession = models.CharField(
        max_length=20,
        db_column="AcademicSession"
    )

    class Meta:
        db_table = "academic_allocation"
        managed = False

    def clean(self):
        super().clean()
        try:
            self.AcademicSession = normalize_academic_session(self.AcademicSession)
        except ValueError as exc:
            raise ValidationError({"AcademicSession": str(exc)}) from exc

    def save(self, *args, **kwargs):
        update_fields = kwargs.get("update_fields")
        should_validate = self._state.adding or update_fields is None or "AcademicSession" in update_fields
        if should_validate:
            current_session = None
            if not self._state.adding and self.pk:
                current_session = type(self).objects.filter(pk=self.pk).values_list("AcademicSession", flat=True).first()
            if self._state.adding or current_session != self.AcademicSession:
                try:
                    self.AcademicSession = normalize_academic_session(self.AcademicSession)
                except ValueError as exc:
                    raise ValidationError({"AcademicSession": str(exc)}) from exc
        super().save(*args, **kwargs)

    def __str__(self):
        return f"Alloc {self.AllocationID}: {self.TeacherID} -> {self.SubjectCode}"
